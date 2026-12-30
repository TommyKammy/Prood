# 39-C2　クラウドAPIの接続試験

## Prood の設定画面を使う場合（39-C2a〜d）

AI 担当者の接続は [ADR 0019](adr-0019-ai-runner.md) に従う。サーバーに永続的な
`PROOD_AI_ENCRYPTION_KEY`（32文字以上）と `PROOD_AI_ALLOWED_HOSTS` を設定する。
既存の暗号化キーを変更すると既存の接続を復号できなくなるので注意する。
管理者が設定 → AIゲートウェイで利用する接続のキーを保存し、用途を割り当てる。
新規登録・キー更新・モデル再確認では OpenAI の `/v1/models` または OpenCode の `/inference/v1/models` に GET し、対応モデルの存在を確認する。タスク本文を使わない。取得できないときは保存済みの接続を維持する。モデル一覧へのアクセスだけでは生成権限や残高は分からない。別途「生成テスト」を実行すると課金される可能性がある。Runner のホストにプロバイダーキーを置く必要はない。
有効な接続を確認してから架空データのプロジェクトに限定して試す。

### 接続ごとのモデル選択

ChatGPT（OpenAI API）、OpenCode Go、OpenCode Console はそれぞれキーと選択モデルを別に保存する。
Go の一覧は `https://opencode.ai/inference/go/v1/models`、生成は
`https://opencode.ai/inference/go/openai/v1/chat/completions` を使用する。
生成時にはワークスペース・利用者・用途・対象ごとに安定した識別子を `x-opencode-session` に付ける。
既存の接続では「モデルを再確認」を押す。取得した一覧のうち、Prood が生成形式と単価を扱える
モデルを選択して「モデルを保存」を押すと、接続を利用中の全用途と生成テストに反映される。
再確認で選択モデルがなくなった場合は別のモデルに切り替えず、再選択まで生成を停止する。
一覧取得エラーでは以前の設定を維持する。

費用は [OpenAI 標準料金](https://developers.openai.com/api/docs/pricing/) と
[OpenCode 通常料金](https://opencode.ai/docs/console/models/) を使った概算。
一時割引は含まない。[Go](https://opencode.ai/docs/console/go/) の月額枠内も
同じ従量課金換算額で予算を管理する。超過時の残高利用設定は OpenCode 側で確認する。

## 独立した比較試験用 CLI

以下は Web 設定を参照しない単独試験用で、予算も別管理。通常の Runner のセットアップでは不要。

[39-C1](phase39-c1-model-survey.md)の2経路を別プロセスの評価コマンドから使用する。試験対象は[39-B](phase39-b-protocol.md)の基本・資料なし・解除・指示引用・矛盾保留の5件。入力の指紋を照合し、任意の文章、実タスク、外部ファイル、接続先URLを引数として受け取らない。ProodのDBや職務トークンも使わない。通常のAI担当者に外部通信を追加しない。

| 引数 | 固定API | 送信するモデル | 1回の予約額 |
|---|---|---|---:|
| opencode | [Console Chat Completions](https://opencode.ai/docs/console/models/) | deepseek-v4.1-flash | $0.0036864 |
| openai | [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) | gpt-6-luna | $0.0013312 |

## 初期設定

macOS / Linux、Node 22.13以降の22系または24系を想定。リポジトリ直下から実行する。専用の利用枠とAPIキーを発行し、対象モデルの利用条件、保存条件、単価を確認する。OpenCodeは従量課金のConsole用、OpenAIはAPI組織内の専用プロジェクト用。CLIのログイン資格やGoの契約を流用しない。

```bash
bash apps/ai-runner/pilot/set-cloud-key.sh opencode
bash apps/ai-runner/pilot/set-cloud-key.sh openai
```

プロンプトで選択先のキーを入力する。値は非表示。引数、環境変数、チャット、リポジトリにキーを書かない。初回設定は既存ファイルを上書きしない。保存先はホーム内の `~/.config/prood-ai-eval/`（700）、各 `opencode.key` と `openai.key`（600、平文）。専用ファイルを読み取り専用で開く。ファイルの暗号化や同一OSユーザーの別プロセスからの隔離は提供しない。更新時は対象キーを発行元で失効させ、そのキーのファイルだけを取り除き再設定する。予算台帳は維持する。

## 実行

```bash
# 通信・キー読み取りなし
node apps/ai-runner/pilot/cloud.mjs opencode
node apps/ai-runner/pilot/cloud.mjs openai
# 実課金あり。実行する側だけを選ぶ。末尾は累計セント上限
env -i HOME="$HOME" PATH="$PATH" node apps/ai-runner/pilot/cloud.mjs opencode --live 5
env -i HOME="$HOME" PATH="$PATH" node apps/ai-runner/pilot/cloud.mjs openai --live 5
```

一度に1社、1件ずつ。HTTPSの送信先をコードで固定しリダイレクトを禁止する。OSの通信制限は別途必要。両経路で同じ日本語の指示と選別を適用し、OpenAIはstore=falseとJSON Schema、OpenCodeはJSONオブジェクトを指定。応答の形式や内容を検査し、本文、ヘッダー、プロバイダーのエラー本文を出力しない。出力の checked は機械検査の通過のみ。内容の正しさを採点する39-C3とは区別する。内容拒否も費用に計上して次に進み、形式不一致、認証失敗、429、タイムアウト（30秒）、モデル・利用量不一致、OpenAIの想定外の料金区分、割込みでは停止する。中止後に利用量が確認できた応答は精算し、結果は採用しない。再試行・別経路への切替はしない。

## 費用と未精算の処理

共有台帳は同じディレクトリの budget.sqlite。金額は10億分の1米ドル単位。上限は起動時の累計判定に使う1〜100セント、既定100。実行を繰り返しても支出は累積する。上限の指定自体は次の起動に引き継がない。2026-12-30の[OpenCode](https://opencode.ai/docs/console/models/)割引前の入力/出力単価0.30/1.20ドル、[OpenAI](https://developers.openai.com/api/docs/pricing/)短文標準0.10/0.50ドル（各100万トークン当たり）を使用。割引・キャッシュは見込まない。単価変更時は実行前に設定とテストを更新する。

各送信前に最大4096バイトの固定リクエストに対して入力8192トークン分を見積もり、出力上限1024を加えて予約する。返却されたトークン数に基づく推計で精算する。プロバイダー追加分、単価変更、税・手数料、他環境での利用は制御できない。請求上限の保証ではない。

HTTPエラー、応答の途中切断、利用量不明、料金区分の不一致などでは予約を残す。未精算が残ると両社の次の送信を止める。台帳初回作成後は以下で確認できる。

```bash
node apps/ai-runner/pilot/cloud.mjs --status
```

used は予約込み、pendingId は未精算番号。実行プロセスの終了と提供元の利用明細を照合し、請求が予約範囲内であることを確認する。確認後、予約から2分以上経っていれば `node apps/ai-runner/pilot/cloud.mjs --account-pending 番号` で予約全額を使用済みにする。金額が確認できない場合や予約超過の場合は再開しない。通信断や中止で請求が取り消されるとは限らない。

## オフライン試験

`node --test tests/phase39-cloud.mjs` は模擬通信、一時ディレクトリ、ダミーキーで両社のリクエストと異常処理を確認する。実キーや実APIの互換性は別途確認する。
