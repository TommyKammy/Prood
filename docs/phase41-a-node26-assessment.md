# Phase 41-A　Node.js 26系への移行影響

基準は Prood c63065ab（実装は main 2c353f0a）。**41-Bへの移行を推奨する。** Node.js 26.13.0 で現行依存のクリーンビルドと代表試験が通った。DockerのCorepack依存は変更が必要。AccessKitは現行同梱版で検証し、npm移行は[41-Dの別作業](issue199-accesskit-assessment.md)とする。

## 試行と結果

git archiveから複数の作業先を作り、開発用DBや既存のnode_modulesをコピーせずに試行した。既存ホストのデータ移行は対象外。Node.js 26.13.0（darwin/arm64、ABI 147）、pnpm 10.34.9 を使用。

| 試行 | 結果 |
|---|---|
| 新規ストア、pnpm install --frozen-lockfile --config.engine-strict=true | 成功。better-sqlite3 13.2.0 のnode-gypビルドも成功。旧Node用のネイティブバイナリは流用しない |
| pnpm build、pnpm typecheck、pnpm check:boundaries | 成功。現行の @types/node は22.20.7 |
| 別コピーで engines.node を >=26.13.0 <27、@types/node を26.6.12に変更しロックを再生成 | pnpm typecheck 成功。下記の実行試験は現行ロックで実施 |
| Vitest unit + db-contracts、SQLite、最大5並列 | 1,907件成功、15件スキップ、失敗0件 |
| 隔離PostgreSQL 18、最大3並列 | db-transactions、stage2-16-backup-restore、stage5b-37-accesskit、mcp-sdk-parity、issue196-replay の5ファイル44件成功 |
| Draflow連携 | [既存の検証版](draflow-delivery.md) df99c5d を別途ビルドし、SQLite・PostgreSQL 18で各3件成功。DRAFLOW_CHECKOUT と PROOD_TEST_DB を明示。PostgreSQLは両製品で別DBを使用 |
| 依存ポリシー・ライセンス単体試験 | 14件成功。配布物検査は148件、例外0件 |
| package-runtime と check-runtime | オフライン梱包成功。外部パッケージ142版、リンク切れ0件。macOSの /tmp は /private/tmp に解決されるため、出力先に pwd -P ベースの実パスを渡す。別名のままでは領域外判定になった |
| 試作Dockerイメージ | Linux arm64、PostgreSQLクライアント16。ネットワークを隔離し空のSQLiteから本番モードで起動、GET /healthz が200、status=ok、dbDriver=sqlite |

Draflowの手元の既存ビルドには decision-audit.js がなかった。上記の結果は固定版の新規ビルドであり、Draflow最新main全体の互換性を表さない。

## 41-Bの変更案

1. [package.json](../package.json)のNode要件と型、ロックを更新。pnpm は10.34.9を維持する。許容範囲と実際の固定版を分け、CIとDockerでは同じ検証済みパッチ版を使う。今回の26.13.0は下限検証用。別パッチを採用するときは再検証する。
2. [CI](../.github/workflows/ci.yml)の10箇所と[依存検査](../.github/workflows/dependencies.yml)の2箇所のsetup-nodeを変更。共通のバージョンファイル参照を検討。Node 22を例示する依存ポリシー試験の文字列は実行環境の指定ではない。
3. [Dockerfile](../Dockerfile)のbaseとruntimeを同時更新。実際の node:26.13.0-bookworm-slim に corepack は存在しなかった。試作では両FROMをこのタグに置換し、ビルド側を次の一行に変更。実行用のオフライン梱包とビルドツールは維持した。

   ```dockerfile
   RUN npm install -g pnpm@10.34.9 && pnpm --version
   ```

4. [README](../README.md)、[AI実行クライアント](../apps/ai-runner/README.md)、[プロジェクト仕様](project-profile.md)の現行要件を揃える。過去の計測条件は維持する。[AI試行用イメージ](../apps/ai-runner/pilot/Dockerfile)は別のダイジェストでNodeを取り込むため、主Dockerfileとは別に版と動作を確認する。

## 41-C以降の完了条件

- Linux amd64、PostgreSQL 16/18の全契約・SLA、ブラウザーE2E、常駐Worker、外部連携、AI試行用コンテナは今回の合格範囲外。CIと配布構成で確認する。
- ホスト上の検証データを引き継ぐ手順は不要。製品としてのDB移行・バックアップ復元試験は維持する。今回の試行ではホストの既存データや稼働サーバーを変更していない。
- 41-DでAccessKitを切り替えた後に認可と依存台帳を再確認する。実行時間や性能の改善は同一条件で比較するまで未判定。
