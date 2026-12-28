# Phase 33-H3　L0の受入確認

[H1の初回評価](phase33-h1-standard-review.md)からの差分。基準は[正式版 v1.0](https://github.com/TommyKammy/ComposableCoreStandard/tree/fc11f79b82e7af34f271a6ae3fcbdf9f08a0e01f)。起点は Prood de81a338 の[main CI 25件成功](https://github.com/TommyKammy/Prood/actions/runs/52212485308)。以下の追加検査はこの実行に含まれない。

## H3-1　CIでの確認

- C-01b　[接続先検査](../scripts/check-database-scope.mjs)で追跡中のコード・構成・Dockerfile・環境別の設定を確認。CI用のローカルURLをCI定義でのみ許可し、同じ値をアプリに置いた見本を拒否する。配備時に注入される接続先の所有者は導入時に確認する。
- C-09a　[共通検査](../scripts/check-standard.sh)で固定形式と任意形式の合成値を個別に検出し、HEADの履歴とWeb配布物を検査する。[配布試験](../scripts/smoke-runtime.mjs)では3種類の一時値について検出動作を確認し、HTML、配信されたシェル、未認証時のエラー、サーバー・ワーカーのログを検査する。履歴上の除外は [.gitleaksignore](../.gitleaksignore) で追跡する。
- C-11a　[CI](../.github/workflows/ci.yml)で実プロジェクトの固定導入を実行。共通検査では一時ディレクトリで一致時の成功と依存変更後の ERR_PNPM_OUTDATED_LOCKFILE を確認する。通信失敗など別のエラーは合格に含めない。

## H3-2・H3-3　入口と権限の照合

[入口台帳](entry-points.md)の登録と[Profile](project-profile.md#entry-points)の認証方式を併せて確認する。業務データを扱うHTTPルートとMCPツールには、永続化層の実行時読み込みの登録はない。起動、保守、復旧、ビルドの4ファイルはProfileに理由を記載した。Better Auth のセッション失効処理で users に書くのは失効基準時刻と更新時刻であり、タスクなどの業務内容は更新しない。

| 対象 | 確認した挙動 | 根拠 |
| --- | --- | --- |
| HTTP・Web | 再ログイン時の同一性、期限切れ、所属の分離。本人・役割の追加申告を含むタスク作成を拒否 | [認証](../tests/contracts/auth-identity.test.ts)・[境界](../tests/contracts/stage5b-37-accesskit.test.ts) |
| MCP | Webと同じ利用者の解決、同意とスコープ。所属先のみ一覧を取得でき、他の区画では作成も拒否 | [OAuth](../tests/contracts/mcp-oauth.test.ts)・[境界](../tests/contracts/stage5b-37-accesskit.test.ts) |
| SSE | 所属先のプロジェクト購読を許可。非所属先と、所属先に別区画のプロジェクトを指定した購読を拒否 | [購読の業務処理](../tests/contracts/stage5b-37-accesskit.test.ts) |
| Webhook・ワーカー | GitHub署名と再送、ワーカーの処理と通知の分離 | [Dev Flow](../tests/contracts/stage5b-40-dev-flow.test.ts)・[ワーカー](../tests/contracts/stage2-13a-worker-retention-sse.test.ts) |
| 保守CLI | サブコマンドの登録、配布試験で初期化・MCP設定・バックアップ・復元を実行 | [登録検査](../tests/unit/project-profile.test.ts)・[配布試験](../scripts/smoke-runtime.mjs) |

## H3-4　開発段階の判定

「受入」はアプリ全体について当該検査またはレビューの根拠が揃ったもの。「部分」は代表操作で確認できたが、操作別の裏付けが残るもの。初回の評価は履歴として維持する。

| ID | H1 → H3 | 判定根拠と残作業 |
| --- | --- | --- |
| C-01a | 済 → 受入 | [正本と全表](project-profile.md)を[移行試験](../tests/contracts/migration-runner.test.ts)と照合 |
| C-01b | 不足 → 受入 | H3-1の接続先・設定検査と違反見本 |
| C-02a | 済 → 受入 | 入口台帳と登録照合。CLIはProfileの一覧に対応 |
| C-02b | 部分 → 受入 | [読み込みと書き込みの検査](../scripts/check-direct-writes.mjs)、[登録差分](../scripts/direct-writes.json)、[回帰試験](../tests/unit/direct-writes.test.ts)。静的に特定できるモジュール名・操作が対象 |
| C-02c | 部分 → 部分 | 上記の認証経路を確認。Enterprise・緊急ログインの有効構成ごとにセッション発行経路と対象操作を突合する |
| C-03a | 部分 → 部分 | [dualの全登録対象](../tests/unit/stage5b-37-accesskit.test.ts)で主体欠落・無効・所属欠落・未定義操作を拒否。各業務操作で同じ拒否が成立する証拠を補う |
| C-03b | 部分 → 部分 | off・shadow・dualで別区画のタスク一覧・作成、検索、受信箱、集計、購読を拒否。添付や再送を含む個別操作と照合を続ける |
| C-09a | 不足 → 受入 | H3-1の履歴・配布物・実行時出力の検査 |
| C-11a | 部分 → 受入 | 固定導入と不一致時の失敗をCIで確認 |

**受入6件、部分3件。L0全体の正式合格は保留。** 次は[更新入口一覧](mutation-inventory.md)の各操作に対し、許可・拒否・拒否後の状態・監査を #142、#143、#145、#197 の受入時に対応付ける。更新一覧に載らない読み取り・購読・非同期処理は入口台帳から補う。#199 で試験が欠落を検出することも検証する。

## 再確認方法

2026-12-28 に下記6ファイルの契約試験でSQLite 62件成功・PostgreSQL専用3件スキップ、PostgreSQL 18で63件成功。PostgreSQLは5ファイル同時実行時にロック領域不足（53200）が4件発生したため、対象5ファイルを直列で再実行した。AccessKitは別に実行。Dockerの配布試験は両DBで成功。

ビルド済みの完全な履歴のある作業ツリーで実行する。PostgreSQLには隔離したテストDBの DATABASE_URL を使用する。

```bash
pnpm check:boundaries
node scripts/check-direct-writes.mjs
bash scripts/check-standard.sh
pnpm test:unit
for db in sqlite postgres; do
  PROOD_TEST_DB="$db" pnpm exec vitest run --project db-contracts --no-file-parallelism \
    tests/contracts/{auth-identity,mcp-oauth,migration-runner,stage5b-40-dev-flow,stage2-13a-worker-retention-sse,stage5b-37-accesskit}.test.ts || exit 1
done
```
