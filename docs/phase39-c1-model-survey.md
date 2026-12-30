# 39-C1　クラウドAPIでの日本語案内文評価

2026-12-30 調査。採用候補は外部API。ローカルの39-Bは過去の測定値として参照し、新しいローカルモデルの比較は行わない。接続、課金、実データ利用は未実施。

## 最初に試すモデル

1. **OpenCode Console 経由の DeepSeek V4.1 Flash 1214 標準版**。従量課金で対象用途と課金枠が確認できる場合に試す。指定は `deepseek-v4.1-flash`、送信先は `https://opencode.ai/inference/openai/v1/chat/completions`。[公式モデル表・料金](https://opencode.ai/docs/console/models/)で確認する。Fast、Ultra Fast、Free は別ID。日付を含まないIDなので測定時に表示名・実際の応答モデル・日時・API経路も記録し、同一版が確認できない試行は区別する。[DeepSeek直販](https://api-docs.deepseek.com/quick_start/pricing/)とはキーもIDも異なる。
2. **OpenAI API**。Console従量課金を使えない場合、または独立した比較対象が必要な場合に、[Responses API](https://developers.openai.com/api/docs/quickstart)で `gpt-6-luna` を候補とする。[料金](https://developers.openai.com/api/docs/pricing/)と当該プロジェクトのモデル利用可否を接続前に再確認する。[API組織のクレジット](https://help.openai.com/en/articles/9039756-billing-settings-in-chatgpt-vs-platform)とChatGPTの利用枠は別管理。
3. **Cloudflare Workers AI と Amazon Bedrock**。追加比較先として残す。[Workers AI](https://developers.cloudflare.com/workers-ai/get-started/rest-api/)はアカウントと対象モデルに対するAPIトークン、[Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)は利用リージョンとモデル、InvokeModel権限を持つ短期のAWS資格を使う構成を想定する。両社で同一モデルが利用できるとは仮定しない。

[OpenCode Go](https://opencode.ai/docs/console/go/) は典型的なコーディングエージェントのリクエストを求めている。日本語案内文の一括評価をGo利用枠に流さない。Consoleのキーがあっても対象モデルの有効化、利用条件、残高、保存条件は別に確認する。自動的に別モデル・別課金先へ切り替えない。

## 料金の目安

仮に1回あたり入力1,000、課金対象出力500トークンを186回、キャッシュなしで実行する。調査時の公表単価、米ドル、100万トークン当たり。税、チャージ手数料、再試行は除外。

| 経路 | 入力 | 出力 | 186回の試算 |
|---|---:|---:|---:|
| OpenCode Console 標準版、割引表示 | 0.12 | 0.48 | 0.067 |
| 同、割引前表示 | 0.30 | 1.20 | 0.167 |
| OpenAI GPT-6 Luna、Standard短文 | 0.10 | 0.50 | 0.065 |

試算は上限ではない。推論トークン、長文、料金変更による差がある。初回は架空の5件、並列1、再試行なし。評価側の累計予算は1米ドルを提案する。送信前に次の1件の最大費用を含めて確認し、料金・利用量・出力上限を確認できない場合は停止する。プロバイダー側での請求上限保証はない。

## 39-C2 で用意するもの

- [ADR 0019](adr-0019-ai-runner.md)の分離を維持する。まずは固定の架空入力のみを読む評価コマンドを別に用意する。Proodサーバーの資格・DB・実タスク・個人のCLI認証情報は渡さない。API用プロセスに選択先の専用キーだけを読み取り専用で渡し、許可したHTTPS宛先に限定する。リダイレクト、ツール実行、外部検索、別プロバイダーへの転送は無効にする。
- キーはリポジトリ外の秘密ファイルまたはシークレット管理から注入する。チャット、引数、ブラウザ、CI、ログに値を残さない。通常のテストは固定応答で実施し、実APIは明示起動のみ。
- 外部送信前に公開済みの架空入力と一致することを検査する。初回は基本、資料なし、矛盾保留、解除、指示引用。応答形式、タイムアウト、停止、429、認証失敗、課金集計を検査する。実APIの拒否理由は本文を保存せず分類する。
- 39-C3では62件×3周でプロバイダー別に再測定する。39-Bで入力拒否されたケースも分母に含み、186試行とAPI送信回数は区別する。選別・生成・内容検査を別集計し、同一条件でモデルごと・周回ごとに異なる出力を採点する。39-Bの採点をそのまま流用しない。39-C4は未使用の例を事前固定し、[受入基準](phase39-b-protocol.md)を維持する。
