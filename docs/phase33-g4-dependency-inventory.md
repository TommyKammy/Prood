# Phase 33-G4-1　共通検査ひな形の適合性と依存棚卸し

対象は [Prood 1fc2a55c](https://github.com/TommyKammy/Prood/tree/1fc2a55c) と [#204](https://github.com/TommyKammy/Prood/issues/204)。
[Composable Core Standard v1.0](https://github.com/TommyKammy/ComposableCoreStandard/tree/98373ba5f690aadabaeff9b1a986b4557895f568) の C-11 と
[検査ひな形の deps.mjs・config.mjs](https://github.com/TommyKammy/ComposableCoreStandard/tree/98373ba5f690aadabaeff9b1a986b4557895f568/検査のひな形/checks) を照合した。

**採用方針**　既存の固定インストールを活用し、共通の期限判定とライセンス方針を採用する。依存の収集はProodに合わせる。ひな形のままでは本番ライセンスの検査対象が0件になり、ルートの判定だけを直してもWeb配布分が5件漏れる。

## 1. 適合状況

| 項目 | 現状 | 次の対応 |
| --- | --- | --- |
| C-11a 固定導入 | [CI](../.github/workflows/ci.yml) は追跡済みの pnpm-lock.yaml で frozen install を実行。隔離した作業コピーでも成功 | 既存の導入を維持。二重にインストールする必要はない。ひな形にフォルダ引数を渡すと固定状態の照合だけで b・c は動かない |
| C-11b 期限 | 対応待ち台帳と定期判定が未整備 | #204 の Critical 7日・High 30日を適用。ひな形の通常期限を超える延長は別途扱う |
| C-11c ライセンス | 配布148件の記載値はすべて共通許可リスト内。自動判定は未導入 | 全件の一覧を残し、配布集合を照合。未分類・取得失敗・予期しない空集合を合格させない |
| C-11d 更新判断 | [プロジェクト概要](project-profile.md) の ENG-02 にはCIの追記事項が残る | ひな形の docs/profile.md に相当する既存の docs/project-profile.md に、依存の更新と脆弱性への対応をPOが判断する旨を記載。個人名や導入組織の体制は含めない |

今回は棚卸しのみ。脆弱性の有無、期限内の対応状況、定期実行の成功は未判定。#204 の受入完了とは扱わない。

## 2. 配布物と宣言の差

Node.js 22.24.0、pnpm 10.34.9 でルートを含む26のマニフェストを確認。単位は外部パッケージの名前と版の組。直接・間接依存を含み、複数箇所にある同一版は1件とした。OS・CPUによって導入される任意依存は変わり得る。

| 集合 | 件数 | 根拠 |
| --- | ---: | --- |
| 導入全体 | 215 | pnpm licenses list --json |
| pnpm の本番分類 | 143 | 同 --prod。ルートに dependencies がなくてもワークスペースを列挙する |
| サーバー・ワーカー | 142 | [配布用ディレクトリ](../scripts/package-runtime.mjs) 内の node_modules の実体。リンクをたどらず [既存検査](../scripts/check-runtime.mjs) と件数を照合 |
| Web | 9 | apps/web/dist/metafile.json の outputs に1バイト以上寄与した外部入力。9件とも配布用 licenses に告知ファイルあり |
| 配布合計 | 148 | 142 + 9 − 共通3件。全件が導入全体にも存在 |
| 今回の配布に含まれないもの | 67 | 215 − 148。開発・試験用など。更新管理用の一覧には残す |

ひな形はルートの dependencies の有無で本番一覧を取得するか決める。Proodは24の子ワークスペースに dependencies がある。ルートだけで判定しない。

- Webとサーバーの共通分は @nobita/core 0.1.1、@noble/hashes 2.4.0、@timelinekit/core 0.5.1。
- Web専用のうち @timelinekit/element 0.5.1 は pnpm の本番分類にも含まれる。
- 残る5件は [knowledge](../packages/features/knowledge/package.json) の @nobita/element 0.1.1、[dashboard](../packages/features/dashboard/package.json) の echarts 6.1.0、gridstack 14.1.1、および間接依存の tslib 2.3.0、zrender 6.1.0。ビルド時に必要な devDependencies が実行コードに入るため、宣言区分だけで除外できない。

配布分の内訳は MIT 128、Apache-2.0 5、BSD-3-Clause 3、ISC 9、BSD-2-Clause 1、MIT-0 1、0BSD 1。Nodemailer は 11.4.1（MIT-0）。これはパッケージ記載値の集計で、個別の著作権表示義務や内包素材の精査は含まない。

## 3. vendor とコンテナ

[packages/vendor](../packages/vendor) のGit追跡対象は tgz 21件。現行lockfile参照の11件は7つの UPSTREAM.json と対応し、全件でファイルの SHA-256 が記録値、SHA-512 がlockfileの integrity と一致。残る10件は現行lockfileで未参照。削除判断は別途行う。ハッシュ一致は同梱ファイルの同一性だけを示す。

| 部品 | 版と用途 |
| --- | --- |
| AccessKit | core・plan-kysely・provider-casl 0.1.0。サーバー側。[再梱包記録](https://github.com/TommyKammy/Prood/blob/aa56a71208b32ee8b1f01aeac7d39ea74f327a0e/packages/vendor/accesskit-UPSTREAM.json) に Node.js 要件を22以上に緩和した記載あり。更新時に上流の対応範囲とProodでの動作を別々に確認 |
| Draflow | core・nodes・rules 0.1.0 はサーバー側。host-conformance 0.6.0 は配布外 |
| Nobita | core・element 0.1.1。core は両方、element は Web |
| TimelineKit | core・element 0.5.1。core は両方、element は Web |

| 用途 | 対象と扱い |
| --- | --- |
| アプリ配布 | [Dockerfile](../Dockerfile) のビルド・実行とも node:22-bookworm-slim。実行層はDebianパッケージと PostgreSQL client 16 または18を追加。ベースと完成イメージを区別する |
| DB | [PostgreSQL構成](../deploy/postgres/docker-compose.yml) は postgres:16-alpine が既定、18も対象。SQLite構成に独立DBイメージはない |
| 開発・結合試験 | postgres:16-alpine / 18-alpine、axllent/mailpit:v1.24、nsqio/nsq:v1.2.1、retracedhq/retraced:1.13.1、[Zabbix試験](../scripts/zabbix/smoke.mjs) の server-pgsql・web-nginx-pgsql（alpine-7.0-latest）。配布分とは別に扱う |

タグは可変。定期確認では対象の実体をダイジェストで記録する。Node.js・DB・ツールの版固定は C-11a の合否対象外。

## 4. 再計測

クリーンなチェックアウトのルートで実行する。配布先には新規の実パスを使う。macOS の /var などの別名は配布スクリプトの SQLite 配置確認で失敗する場合がある。

```sh
set -e
pnpm install --frozen-lockfile
pnpm build
out=$(mktemp -d)
out=$(cd "$out" && pwd -P)
node scripts/package-runtime.mjs "$out/runtime"
node scripts/check-runtime.mjs "$out/runtime"
node scripts/dependency-inventory.mjs "$out/runtime" > "$out/inventory.json"
git ls-files 'packages/vendor/*.tgz'
```

[集計スクリプト](../scripts/dependency-inventory.mjs) の workspaces に宣言、packages に各版の分類、differences に集合差、archives に上流記録またはlockfileにあるファイルの照合結果を出す。未参照の旧版は git ls-files と比較する。現行のpnpm lockfileのインライン形式を前提とする。件数は固定値でテストせず、差分と照合結果を確認する。

## 5. 後続の推奨順

1. **G4-2**　C-11d のPOの役割と期限を明記し、C-11b の対応待ち一覧を整備する。ひな形の id・found・due・reason を維持し、未登録、期限超過、日付不正、取得失敗を区別する。期限当日は有効。ひな形は規定日数を超える期限を拒否するため、延長時は元の発見日・期限を残し、延長期限・理由・承認した役割を別に記録する。
2. **G4-3**　コード変更がなくても実行する定期検査を追加し、vendor の上流版・ローカル変更とコンテナの対象範囲を明示する。未登録、期限境界、延長の記録不足、データ取得失敗を見本で回帰確認する。
3. **G4b**　C-11c の判定に配布集合を使う。今回のWeb専用5件を含む事例と、開発専用の事例を検証する。配布物にあり一覧にないものは要確認とし、例外は対象と理由を限定する。
