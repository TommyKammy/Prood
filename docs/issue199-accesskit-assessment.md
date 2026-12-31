# #199 第1.5段階　AccessKit 0.1.1 移行影響と試験の共通化

[第1段階](issue199-coverage-review.md)の基準は Prood main 2c353f0a。103c3383 の git archive を隔離して試行した。[AccessKit 4a7b139](https://github.com/TommyKammy/AccessKit/tree/4a7b139644ba2de895e356ad278ef2634e400e17) と [0.1.1 リリースノート](https://github.com/TommyKammy/AccessKit/blob/v0.1.1/docs/release-notes/0.1.1.md) を参照。

**判断案：#199 は現行の認可ポートで継続し、npm移行は別の変更として扱う。** 既存3製品のソース差分はスコープ名・コメント・版表示に限られ、更新しても検出力の測定機能は増えない。共通化の効果は、既にある判定結果とテストの再利用から得られる。

## 移行試行

1. ルート package.json の旧3製品の file override を除外し、[アダプター](../packages/integrations/accesskit/package.json)の core・provider-casl・plan-kysely を @accesskit-js スコープの 0.1.1 に完全固定した。catalog-and-policy.ts、evaluator.ts、sql-plan.ts の参照と、[管理API試験](../tests/contracts/stage5b-37-accesskit.test.ts)の providerVersion 期待値を更新した。業務ロジック・DB・モードは変更していない。
2. Node.js 26.13.0、pnpm 10.34.9 で pnpm install --prefer-offline --no-frozen-lockfile --ignore-scripts、続いて pnpm install --frozen-lockfile --offline --ignore-scripts と pnpm typecheck が成功。Kysely 0.29.9、CASL 7.1.3 は維持。ロックファイルにはnpm配布物のintegrityが入る。オフライン再検査は取得済みストアを使用した。
3. db-contracts の stage5b-37-accesskit、i1a-u01-due-change-http、mcp-sdk-parity、phase33d2-maintenance、work-items-outbox を実行。

| 環境 | 結果 |
|---|---|
| Node 26.13.0、SQLite | 43件成功。PostgreSQL専用のRLS・トランザクション設定確認1件は対象外 |
| Node 26.13.0、PostgreSQL 18 | 44件成功 |
| Docker Node 22.23.5 | esbuildで単一ファイル化したアダプターのdual判定のみ。タスク書込でmember許可、viewer拒否、ともに既存判定と一致 |

全CI・実運用イメージ・本番性能は未検証。上記は通常実装の結果で、#199の見逃し件数ではない。

## 移行時の判断事項

- 公開3製品の engines.node はすべて >=26.13.0 <27。[旧同梱物](https://github.com/TommyKammy/Prood/blob/aa56a71208b32ee8b1f01aeac7d39ea74f327a0e/packages/vendor/accesskit-UPSTREAM.json)は梱包時に >=22.0.0 に緩和していた。[Prood](../package.json)は >=22.0.0、[CI](../.github/workflows/ci.yml)と[Docker](../Dockerfile)は22系。単体動作だけでは対応を保証できない。
- Proodが22系を維持するなら現行同梱版を継続する。npm移行はAccessKit側で対応版を公開するか、Prood側で26系への移行を決め、ビルド・実行・CIの対象をそろえてから実施する。新版はDeveloper Previewのため版を固定する。
- 移行PRでは旧tgz・来歴台帳の扱い、依存棚卸し、ADR 0008、配布・復旧手順、管理画面の版表示を合わせる。旧構成に戻す場合はロックファイルと同梱物、import、実行環境を同じリビジョンに戻す。今回の試行で実リポジトリの依存は変更していない。

## #199で分ける責務

| 範囲 | 推奨 |
|---|---|
| 認可 | [AuthorizationEvaluatorPort](../packages/application/src/authz-port.ts) の入力・結果を共通の試験補助で観測する。ロール、操作、資源、期待する判定を表で管理。期待値は業務仕様から決める。 |
| 業務上の証拠 | Prood側でHTTP・MCP応答、申請、通知、成功監査の不発生と拒否監査、再送の状態を照合する。既存の[期限変更試験](../tests/contracts/i1a-u01-due-change-http.test.ts#L167)を再利用する。 |
| 監査 | [audit](https://github.com/TommyKammy/AccessKit/blob/v0.1.1/packages/audit/src/index.ts) はイベント形式と配送先の契約を提供する。イベント自体の欠落は形式検証だけでは分からない。[audit-kysely](https://github.com/TommyKammy/AccessKit/blob/v0.1.1/packages/audit-kysely/src/index.ts) はPostgreSQL向けで、SQLite共通の既存outboxを置換する根拠はない。 |
| 定時処理・CLI | 停止条件、処理対象、無変更、ロールバックはProod固有。Gatewayの導入は今回の前提に含めない。 |
| 試験の有効性 | 更新・監査台帳と試験結果を対応付ける。未実行、環境障害、無関係な失敗は検出成功から除外する。新規対象の自動収集と全件評価は引き続き別途必要。 |

[現行アダプター](../packages/integrations/accesskit/src/evaluator.ts)は既定off。shadowは比較して既存判定を採用し、dualは両方の許可を要求する。dualで403になっても両方の判定が期待どおりとは限らない。次段階では期限変更の同じ試験条件で最終結果とポートの呼出・比較結果を分けて記録する。業務操作がポートを経由しない場合も明示する。別アプリでも同じ試験補助を使えると実証してからAccessKitへの切り出しを判断する。
