# AI実行クライアント（Phase 38-B）

[ADR 0019](../../docs/adr-0019-ai-runner.md) の単発実行版。**`--once` のモデルは固定文を返す模擬プロセスだが、指定先のAPIでは実際に依頼を引き受け、結果を提出する。** 試験用の架空データだけを使う。Claude Code、Codex、外部推論APIは呼ばない。

## 起動

Node.js 26.13.0、pnpm、POSIX環境でリポジトリのルートから実行する。専用の1プロジェクト・1職務に list、claim、renew、result だけを付与する。職務資格は [ADR 0018](../../docs/adr-0018-ai-assignee.md) の worker-secret で発行したファイルを使う。資格と実行記録はリポジトリ外に置く。資格ファイルは実行者所有の0600、実行ディレクトリは実行者所有の0700とする。

```sh
pnpm --filter @prood/ai-runner build
mkdir -m 700 "$HOME/prood-trial-state"
node apps/ai-runner/dist/cli.js --once https://prood.example.invalid PROJECT_ID \
  "$HOME/prood-trial-secret/credential" "$HOME/prood-trial-state"
```

ホスト名とプロジェクトIDを試験環境の値に置き換える。オリジンにはパスや末尾のスラッシュを含めない。1回につき1件まで。常駐・自動巡回は行わない。同一職務では必ず同じディレクトリを使い、多重起動しない。処理中の変更は一度だけ再確認し、古い出力を破棄する。

終了コード0では実行番号と状態をJSONで出力する。idle は対象なし、review は人の確認待ち、review_changed は提出時点で入力変更あり。いずれもタスクの完了操作は行わない。異常時は本文や資格を含まない理由を標準エラーに出して終了コード1を返す。

## 実行記録と復旧

- `job.json` にキー、対象ID、版、指紋、期限等を原子的に記録する。チャットやIssueに貼り付けない。結果受領時に削除する。応答消失時は実行中に限り同じ本文・キーで再送し、新しいキーで延長に成功してから生成を再開する。
- 再起動時は同じ引数で未確定の引き受け・更新を再照合する。開始から24時間を過ぎた記録は自動実行しない。停止・取り上げ・期限切れ時は、管理画面で人への返却を確認する。release 権限はない。
- `VERIFY_SUBMISSION` の場合は提出本文を保持していない。自動で再提出せず、タスク詳細と管理者の監査で実行番号を照合する。確認待ちなら人が内容を確認し、未提出なら取り上げか期限回収を確認する。処理済みと判断してから記録を専用ディレクトリ外の非公開領域へ退避する。
- 初回の引き受け競合が INVALID_CLAIM で確定した場合だけ、未取得の依頼の記録を削除して終了する。再起動で次の候補を探せる。CHECK_JOURNAL は記録の破損、接続設定の不一致、保存期間超過などを示す。新しい依頼は取得せず、担当者が状態を照合する。
- 強制終了で `running` が残った場合は同じディレクトリを使用中のプロセスがないことを確認し、空の running ディレクトリだけを除去する。job.json は残す。

## 設定

環境変数の接頭辞は `PROOD_RUNNER_`。時間はミリ秒単位。既定値は HEARTBEAT_MS=30000、TIMEOUT_MS=5000、MARGIN_MS=15000、GENERATION_MS=120000、RETRIES=2、SUMMARY_LIMIT=2000。試験用に MOCK_DELAY_MS で応答を遅延し、MOCK_FAIL=1 で異常終了を再現できる。

子プロセスには専用の空の作業ディレクトリと空の環境変数を渡す。同じOS利用者で動く固定プログラムであり、OSの権限分離やネットワーク隔離は提供しない。任意コマンドには対応しない。

## 隔離されたローカル実証

[38-Cの手順と制約](../../docs/phase38-c-isolation.md) を参照。リポジトリ直下で `bash apps/ai-runner/pilot/run.sh probe` の成功後、`bash apps/ai-runner/pilot/run.sh trial` で試験用Proodに接続する。内部用の `--pilot` は試験入口だけに接続し、模擬版への切り替えは行わない。切断すると推論コンテナも終了するので、再試験はスクリプトから行う。

## 38-D 障害時の実証

38-Cと同じ前提で、リポジトリ直下から以下を順に実行する。各回で試験環境を作り直す。

```sh
bash apps/ai-runner/pilot/run.sh trial
bash apps/ai-runner/pilot/run.sh recovery
```

- trial は管理者の停止、recovery は通信断、提出時の強制終了、権限撤回を扱う。試験時の延長間隔は1秒。API拒否時刻、CLIが拒否を出力したことをホストが観測した時刻、推論コンテナの終了確認時刻を操作開始から測る。終了確認にはCLIの終了待ちとDockerの照会時間を含む。
- 通信断は、生成中の延長がDBに反映された後、HTTPS入口で応答を返さずに接続を3回切って再現する。推論コンテナの終了と未提出を確認し、モデルを再起動して同じ記録でCLIを起動する。未確認の延長を同じキーで照合し、新しいキーで再延長する。
- 提出確定から応答までの間にCLIを強制終了する。残ったロックを検知し、プロセス終了を確認してロックを除いた後も VERIFY_SUBMISSION で止まることを検証する。試験ではDBの確認待ちと提出回数を検査してから記録を退避する。実利用時の照合と退避は人が行う。
- 別の依頼で4権限を撤回する。生成中の依頼が人へ戻り、遅延提出が拒否され、先の確認待ち1件だけが残ることを検査する。

## 38-E タスク詳細での差し戻しと完了

38-Cの前提に加えてPlaywrightのChromiumを用意し、リポジトリ直下で `bash apps/ai-runner/pilot/run.sh review` を実行する。専用のSQLiteを使い、ブラウザはローカルの試験画面に、実行CLIは同じ試験DBを使う隔離したHTTPS入口に接続する。画面にはAIの資格を渡さない。

Playwrightが人の役割で、AIへの依頼、下書きの確認、開始時刻の追記を求める差し戻し、再提出内容と初稿の比較、完了を操作する。再依頼のID・引き受け番号・再送キーと提出件数をDBで検査し、再読み込み後も差し戻し理由と両方の本文を開けることを確認する。画面記録は test-results/pilot-review 配下。通常のE2Eでは固定文のモデルとアプリ内の試験用リクエストを使い、Dockerや重みの取得は行わない。

## 39-A 生成品質の反復検証

38-Cと同じDocker・ローカルモデルを用意し、リポジトリ直下で次のコマンドを実行する。Proodの登録、DB、外部APIは使わない。実行時の標準出力に架空の案内文が含まれるため、入力はリポジトリの固定例に限定する。

```bash
set -euo pipefail
log=$(mktemp)
bash apps/ai-runner/pilot/run.sh quality | tee "$log"
node apps/ai-runner/pilot/quality-report.mjs < "$log"
```

[10件の固定入力](pilot/quality.mjs) を同じ順で3周する。各回で新しい実行コンテナから既存のUnixソケットを通し、モデル準備後の送信から応答検証までを測る。失敗回を置き換える再試行はしない。推論コンテナが異常応答を拒否して終了した場合は、次の入力用に再起動する。集計は30件揃わない場合や、失敗の終了コードと理由が対応しない場合に失敗する。所要時間の集計には失敗回も含める。[基準測定と生成文](../../docs/phase39-a-quality.md)も参照。

accepted は形式・長さなどの検証を通過した件数、matched は入力ごとに指定した語句の条件も満たした件数。必ず入力と出力を読み比べて、日時・場所の取り違え、未確定事項の断定、根拠のない条件追加、引用文の誤採用を確認する。定型的な挨拶と参加の呼びかけは許容する。長文の検証対象は来場者向けの短い案内への要約に限る。

### 39-A2　旧案の除外と確定した引用の保持

通常の試行では推論前に明示された旧案を除く。`quality` と `baseline` は比較のため旧方式のまま実行する。前者は従来10件、後者は追加6件が対象。`compare` は新方式で全16件を3周する。各実行のログは分けて保存する。

```bash
set -o pipefail
for mode in baseline compare; do
  log=$(mktemp)
  bash apps/ai-runner/pilot/run.sh "$mode" | tee "$log" || exit 1
  node apps/ai-runner/pilot/quality-report.mjs "$mode" < "$log" || exit 1
done
```

[比較結果・適用範囲](../../docs/phase39-a2-quality.md)を参照。語句判定に加え、原文にない約束や条件も照合する。

### 39-A3　未使用の言い換えと確定情報の過剰除外

39-A2の入力処理を固定し、新しい架空の10件を検証する。最初のコマンドはモデル不要。入力での必須語の欠落（missing）、除外対象の残存（retained）、入力全体の拒否（rejected）を確認する。撤回文の残存だけでは誤採用と判定しない。生成結果と原文を別途照合する。

```bash
set -o pipefail
node apps/ai-runner/pilot/quality-source.mjs
log=$(mktemp)
bash apps/ai-runner/pilot/run.sh holdout | tee "$log" || exit 1
node apps/ai-runner/pilot/quality-report.mjs holdout < "$log"
```

[39-A3の結果と再集計手順](../../docs/phase39-a3-quality.md)を参照。測定済みの10件は以後、既知の回帰ケースとして扱う。

### 39-A4　入力の選別と生成後の内容検査

通常の試行では、明示的な部分撤回と確定範囲を選別し、案内文の形式検査後に選別済みの資料と照合する。入力の境界が曖昧なら推論前に拒否する。検出対象の誤りがある生成文は実行側に返さず、既存の失敗経路で推論コンテナを終了する。記録は `rejected:input` または `rejected:content`。同じ入力を自動再試行しない。依頼者との確認が必要な場合も自動で質問は送らない。

```bash
set -o pipefail
node apps/ai-runner/pilot/quality-source.mjs reviewed
for mode in reviewed followup; do
  log=$(mktemp)
  bash apps/ai-runner/pilot/run.sh "$mode" | tee "$log" || exit 1
  node apps/ai-runner/pilot/quality-report.mjs "$mode" < "$log" || exit 1
done
```

`reviewed` は現行方式で既存26件と追加6件を3周、`followup` はそのうち指示を補った3件のみを3周する。両者の分母は合算しない。比較用の `quality`・`baseline` は39-A、`compare`・`holdout` は39-A2の選別方式を使い、39-A4の内容検査を適用しない。[測定結果と限界](../../docs/phase39-a4-quality.md)を参照。

### 39-B　固定評価セットによる受入試験

[事前の基準](../../docs/phase39-b-protocol.md)に沿い、39-A4の32件と新規30件を3周する。架空データのみ。モデルは deepseek-r1:8b、測定時のマニフェストの SHA-256 は `6995872bfe4c521a67b32da386cd21d5c6e819b6e0d62f79f64ec83be99f5763`。入力と指示はコミット bc15a24 で固定した。初回測定以降は全件を既知の回帰ケースとして扱う。

```bash
set -o pipefail
log=$(mktemp)
bash apps/ai-runner/pilot/run.sh generalization | tee "$log" || exit 1
node apps/ai-runner/pilot/quality-report.mjs generalization < "$log"
```

[初回の保存記録](../../docs/phase39-b-samples.txt)の再集計は、上の最終行の入力を `docs/phase39-b-samples.txt` に変更する。起動時の表示を除き、失敗行を含めて保存した。語句一致は内容の正しさを保証しない。

[受入判定と不合格の内訳](../../docs/phase39-b-acceptance.md)は `node apps/ai-runner/pilot/acceptance.mjs` で再集計できる。

### 39-C3 / C3a　クラウド比較

登録済みのOpenAIとOpenCode Goを使う。Consoleは対象外。
[初回の比較](../../docs/phase39-c3-comparison.md)と[出力形式・必須情報保持の再検証](../../docs/phase39-c3a-comparison.md)はそれぞれ
`node apps/ai-runner/pilot/cloud-acceptance.mjs c3` と
`node apps/ai-runner/pilot/cloud-acceptance.mjs c3a` で通信せずに再集計できる。
終了コード0は記録の整合性を示す。受入判定は各モデルの `accepted` を参照。

### 39-C2d　設定画面の接続を使う

[AIゲートウェイへの接続手順](../../docs/adr-0019-ai-runner.md#39-c2d-の試行手順)に従い、専用の `draft` 権限と `--gateway` を指定する。Prood の資格だけで実行し、APIキーは Prood サーバーで管理する。以下の単独試験とは別に月間上限を設定する。

### 39-C2　OpenCode Console / OpenAI の接続試験

[設定・費用・復旧手順](../../docs/phase39-c2-cloud.md)を参照。リポジトリ直下で以下を実行すると外部通信なしで試行件数と予約額を確認できる。既定のProod起動やCIから実APIへの送信は行わない。

```bash
node apps/ai-runner/pilot/cloud.mjs opencode
node apps/ai-runner/pilot/cloud.mjs openai
```
