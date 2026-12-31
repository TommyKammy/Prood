# Zabbix 7.0 設定例と接続試験

[外部監視連携仕様](external-monitoring.md)に沿って、Proodの外部から障害と復旧を判定する例。Proodの起動にZabbixは不要。以下の設定例は、新規の検証用Zabbixだけを対象にしている。

## 1. 取得経路と設定

検証用の[収集プロセス](../scripts/zabbix/probe.mjs)はAPIとWorkerのループバックからHTTP応答を取得し、APIから送られたOTLPのHTTPリクエスト数を集計する。Zabbixは数値だけに絞ったJSONを取得する。通知先の[試験用Webhook](../scripts/zabbix/receiver.mjs)は収集プロセスとは別のコンテナで動作する。

| Zabbixの設定項目 | 例 |
| --- | --- |
| ホスト名 | `Prood` |
| 親アイテム | HTTP agent、キー `prood.snapshot`、GET、応答本文、型はテキスト、期待コード200 |
| 取得先 | 試験ネットワーク内の `http://probe:8081/snapshot`。実環境では認証・暗号化した収集経路に置換 |
| 依存アイテム | キー `prood.<項目名>`、数値（整数・符号なし）、前処理はJSONPath `$.<項目名>`、抽出失敗時は値を破棄 |
| トリガー | 障害イベントの生成は単一。親アイテムの欠測を子のしきい値と別に監視 |
| アクション | 対象ホストに限定。障害時と復旧時に各1回、固定の状態名とトリガー名をローカルWebhookへ送信 |

登録処理は[Zabbix API設定例](../scripts/zabbix/configure.mjs)、試験用の判定値は[limits.mjs](../scripts/zabbix/limits.mjs)を参照。Zabbixの仕様は[依存アイテム](https://www.zabbix.com/documentation/7.0/en/manual/config/items/itemtypes/dependent_items)、[履歴関数](https://www.zabbix.com/documentation/7.0/en/manual/appendix/functions/history)、[アクション](https://www.zabbix.com/documentation/7.0/en/manual/api/reference/action/object)を参照。

| JSON項目 | 元の値 |
| --- | --- |
| `api`, `worker`, `collection` | API疎通、Worker疎通、Worker統計取得の成否（1または0） |
| `poll` | Workerの `poll.overdueSeconds` |
| `auditAge`, `auditFailure` | 監査未配送の最古秒数、失敗件数 |
| `automationAge`, `held`, `deliveryFailure` | Draflowの取得可能な最古秒数、結果不明件数、確定失敗件数 |
| `schedulesAge`, `scheduleFailure` | 定時処理の最古遅延秒数、Worker起動後の失敗累計 |
| `emailAge`, `emailFailure` | メールの最古遅延秒数、失敗行数 |
| `aiExpired`, `aiFailure` | AIの期限切れ実行数、失敗行数 |
| `requests`, `errors`, `otlp` | APIのOTLP累積応答数、うち5xx数、直近10秒の受信有無。疎通用ルートは件数から除外 |

### 判定式の例

以下は30秒間隔の取得を想定した障害側の式。時系列が欠けた場合は直近値だけで復旧させない。復旧条件は外部監視連携仕様の第1〜4節に従って別に設定する。

| 判定 | 式 |
| --- | --- |
| 収集元が90秒以上無応答 | `nodata(/Prood/prood.snapshot,90s)=1` |
| Workerの通常処理が2回連続で120秒以上遅延 | `min(/Prood/prood.poll,#2)>=120 and count(/Prood/prood.poll,60s)>=2` |
| Draflowの結果不明あり | `last(/Prood/prood.held)>0` |
| メール滞留が300秒以上 | `last(/Prood/prood.emailAge)>=300` |

試験では親アイテムを2秒間隔で取得し、収集停止は30秒の `nodata` で判定する。正常な空キューの経過秒は試験用に0へ正規化する。統計取得失敗時はキューの値を省略し、依存アイテムに直前の値を維持させる。親の受信が続いても必要な子だけが更新されない場合は、その子の欠測も監視する。

**試験値をそのまま長期監視に使わないこと。** 試験では失敗累計とHTTP比率に既知の値を与え、判定を短縮している。実環境では再起動をまたがない増分を収集側で計算し、直近5分の対象数と5xx数を使う。例として120件中6件が5xxなら5%となる。2分間の継続と、解除時に1%未満が5分間続くことも確認する。APIとWorkerが別ホストの場合はそれぞれの収集元を分け、同一DBのキュー件数は重複加算しない。

## 2. 隔離環境での再実行

Node.js 26.13.0とDockerを使い、リポジトリ直下で実行する。

```sh
docker build -t prood:g24-smoke .
node scripts/zabbix/smoke.mjs prood:g24-smoke sqlite
node scripts/zabbix/smoke.mjs prood:g24-smoke postgres
```

[試験スクリプト](../scripts/zabbix/smoke.mjs)は毎回専用の内部ネットワーク、DB、Zabbix Server・Web、収集・受信コンテナとProodを作成する。ホストへのポート公開、既存DBへの接続、実在する宛先への送信は行わない。試験用のZabbix初期アカウントのメディア設定を変更するので、設定スクリプトを既存環境で単独実行しない。通常終了時と試験失敗時には作成したコンテナと匿名ボリューム、ネットワークを破棄する。

Dockerの自動割当用アドレスプールに空きがない場合は、既存のネットワークと重ならない未使用のプライベートCIDRを環境変数 `PROOD_SMOKE_SUBNET` に指定する。SQLiteは内蔵Worker、PostgreSQL 18は独立Workerを起動する。Zabbix自身のDBは双方とも別のPostgreSQL 16を使用する。

## 3. G2-4での確認結果

Zabbix Server 7.0.33を使用。Proodは `da3fe45c` のDockerfileからビルドした。検証用のコンテナは同じ内部ネットワークで動かし、Proodと収集プロセスだけがネットワーク名前空間を共有した。実際の配備先のネットワークや外部通知先は使用していない。

| 試験 | SQLite・内蔵 | PostgreSQL 18・独立 |
| --- | --- | --- |
| HTTP取得、OTLPメトリクス受信、Zabbix履歴への格納 | 親1件、依存18件 | 親1件、依存18件 |
| Proodコンテナの停止と再起動 | API・Worker・統計取得を同時に検知 | Workerと統計取得を検知。API単独停止も別に検知 |
| 収集プロセスの停止と再起動 | 欠測・復旧を受信 | 欠測・復旧を受信 |
| ローカルWebhookでの照合 | 障害18件・復旧18件 | 障害18件・復旧18件 |

**実プロセスで確認した範囲**　APIに試験リクエストを送り、OTLPの応答件数がZabbixの履歴で正になったことを確認した。API・Workerの停止にはDockerの停止と再起動を使用した。収集プロセスだけを終了した試験では、別コンテナのWebhookで欠測通知と復旧通知を受信した。

**合成値で確認した範囲**　通常処理の遅延、監査・Draflow・定時処理・メール・AIの滞留と失敗、Draflowの結果不明、5xx比率の計13条件は、試験用の収集結果に値を重ねてZabbixに入力した。続けて統計取得失敗だけを送信し、先の13条件に対する誤復旧がないことを確認した。正常値に戻した後に復旧イベントを照合した。試験全体で受信した状態と項目名の組み合わせを件数込みで比較し、重複と欠落がないことを検査した。

外部サービスの実障害、実負荷でのしきい値の妥当性、長時間の継続条件、本番の暗号化経路・通知到達はこの試験では確認していない。
