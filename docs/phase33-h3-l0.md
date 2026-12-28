# Phase 33-H3　L0の受入確認

[H1の初回評価](phase33-h1-standard-review.md)からの差分。基準は[正式版 v1.0](https://github.com/TommyKammy/ComposableCoreStandard/tree/fc11f79b82e7af34f271a6ae3fcbdf9f08a0e01f)。起点は Prood de81a338 の[main CI 25件成功](https://github.com/TommyKammy/Prood/actions/runs/52212485308)。以下の追加検査はこの実行に含まれない。

## H3-1　CIでの確認

- C-01b　[接続先検査](../scripts/check-database-scope.mjs)で追跡中のコード・構成・Dockerfile・環境別の設定を確認。CI用のローカルURLをCI定義でのみ許可し、同じ値をアプリに置いた見本を拒否する。配備時に注入される接続先の所有者は導入時に確認する。
- C-09a　[共通検査](../scripts/check-standard.sh)で固定形式と任意形式の合成値を個別に検出し、HEADの履歴とWeb配布物を検査する。[配布試験](../scripts/smoke-runtime.mjs)では3種類の一時値について検出動作を確認し、HTML、配信されたシェル、未認証時のエラー、サーバー・ワーカーのログを検査する。履歴上の除外は [.gitleaksignore](../.gitleaksignore) で追跡する。
- C-11a　[CI](../.github/workflows/ci.yml)で実プロジェクトの固定導入を実行。共通検査では一時ディレクトリで一致時の成功と依存変更後の ERR_PNPM_OUTDATED_LOCKFILE を確認する。通信失敗など別のエラーは合格に含めない。
