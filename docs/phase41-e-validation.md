# Phase 41-E　Node.js 26・AccessKit 0.1.1 の受入と性能比較

## 判定範囲

- 移行前は 477d0b2f（Node.js 22.23.5、同梱 AccessKit 0.1.0）、移行後は fdbfc792（Node.js 26.13.0、npm 版 AccessKit 0.1.1）。pnpm は両方とも 10.34.9。
- [41-A](phase41-a-node26-assessment.md) は移行調査、[41-C](phase41-c-node26-validation.md) は旧 AccessKit での全体検証。41-D で core、plan-kysely、provider-casl を更新した。既定の認可モードは off を維持した。
- 比較対象には41-Cの画面修正も含む。Node.js 単独の効果、実ユーザーの応答時間、異なるホストでの改善率を示す測定ではない。

## 比較方法

Linux arm64 の同一 Docker ホストで両コミットの git archive を別々にビルドした。両方とも bookworm-slim、pnpm を npm から固定版で導入し、凍結ロックファイルでインストール。各 build ステージに tests、scripts、vitest.config.ts を追加した計測用イメージを作成した。実行時の Node とネイティブモジュールを同じイメージ内で揃えた。

測定は指標ごとに旧→新、新→旧、旧→新の順で直列に3組実施。各回は新しいアプリコンテナを使用した。値は各回の代表値3個の中央値。転送量は各ビルド1回。

- `pnpm measure:shell` の TOTAL は両方とも未圧縮21,411 B、gzip 8,269 B。目標12,288 B、上限16,384 B以内。ネットワーク転送時間は含めない。
- `pnpm build` 後に `node scripts/measure-accesskit.mjs` を実行する。[同一の計測コード](../scripts/measure-accesskit.mjs)を両版に使用。dual でメンバー許可と閲覧者拒否を交互に検証する。1万回の予熱後、2万回×9組の1呼出当たり平均時間の中央値を取得。ポリシー初回コンパイル、HTTP、DBは含めない。
- [SSE試験](../tests/contracts/stage2-13a-sse-load.sla.test.ts)は `PROOD_TEST_DB=sqlite` または `postgres` で `pnpm exec vitest run --project db-sla`。PostgreSQL は16・18の各 alpine イメージで独立した一時DBを用意し、同一メジャー内で同じサーバーに接続、実行ごとにスキーマを分離した。接続50本、予熱10回、計測50回。書き込みトランザクションのp95が各回50ms以下であることを確認する。

## 実測結果

括弧内は各回の測定値を実施順に記した。書き込みの中央値は各試験が出力した中央の標本を使った。

| 指標 | 移行前 | 移行後 | 差 |
|---|---:|---:|---:|
| 認可判定 µs/回 | 7.98（7.98、7.70、8.38） | 6.81（6.84、6.50、6.81） | −1.17 µs |
| SQLite 書き込み p95 | 6.60（6.60、5.35、7.00） | 8.57（8.57、8.79、8.55） | +1.97 ms |
| PostgreSQL 16 書き込み p95 | 6.66（6.30、6.82、6.66） | 6.95（6.37、7.63、6.95） | +0.29 ms |
| PostgreSQL 18 書き込み p95 | 6.53（6.32、7.20、6.53） | 6.69（6.66、7.68、6.69） | +0.16 ms |

書き込みの各回の中央値をさらに中央値で比較すると、SQLite は3.81→2.05 ms、PostgreSQL 16 は5.22→4.81 ms、18 は5.24→4.85 ms。SSE は全18回で50 ms以内だった。

SQLite は3回とも移行後のp95が移行前の最大値を超えた。約30%の増加は継続観測の対象とする。次の性能検証では同じアプリコミットと同じAccessKitを使い、Nodeの版だけを変えて回数を増やし、長い書き込みとイベントループ遅延の関係を確認する。PostgreSQLのp95は前後の測定範囲が重なるため、この結果だけで差が安定しているとは判断しない。

## 最終受入

**ローカル受入は合格。** 既存のSSE基準と初回転送量の目標を満たし、移行後の以下の試験で失敗はなかった。SQLiteのp95上昇は残る。GitHub Actionsでの判定は別途必要。

| fdbfc792 での確認 | SQLite | PostgreSQL 16 | PostgreSQL 18 |
|---|---:|---:|---:|
| 認可・監査等のDB契約試験 | 43成功、1スキップ | 44成功 | 44成功 |
| Chromium E2E | 9成功 | 9成功 | 9成功 |

DB試験は stage5b-37-accesskit、i1a-u01-due-change-http、mcp-sdk-parity、phase33d2-maintenance、work-items-outbox。SQLiteでの対象外はPostgreSQL専用のRLS・トランザクション設定確認。E2Eは stage5b-hardening-c、stage5c-exit、business-apps、phase22-project-overview の4ファイル。dualの管理API・画面、MCP、設定、41-Cの再描画・保存の回帰を含む。

41-Dのレビューでは、オフラインでの凍結インストール、型検査、境界検査、実行用の再梱包、依存元検査と配布対象148件のライセンス検査（例外0件）を確認した。旧版の再梱包記録は履歴に残し、現行の実行用パッケージにはnpmの3製品だけを含める。製品全体のE2E再実行、Linux amd64、本番負荷試験、実モデル接続はこの最終確認に含まない。
