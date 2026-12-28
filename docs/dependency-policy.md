# 依存の確認（C-11）

[判断する役割](project-profile.md)と[棚卸しの基準](phase33-g4-dependency-inventory.md)を参照。
[Dependencies](../.github/workflows/dependencies.yml) は main 宛てのPRと main の更新時に固定導入・ビルドを行う。
成果物 dependency-inventory の inventory.json で導入全体、実行用、Web同梱分、宣言との差を確認する。

main の notices ジョブは [Dependabot の既存の通知](https://docs.github.com/en/rest/dependabot/alerts#list-dependabot-alerts-for-a-repository) を全ページ読み、未解決の Critical・High を番号単位で集計する。
これは既定ブランチに対する通知。PRの差分やコンテナ内のOS、同梱コードの網羅的な評価には使えない。
Dependabot alerts を有効にし、このリポジトリの Dependabot alerts 読み取りに限定した資格情報を Actions secret の DEPENDABOT_ALERTS_READ に設定する。
PRではこのジョブを実行しない。通知本文をログや成果物に出さない。
開発中は件数を警告し、未設定・取得失敗・形式不正は状態不明と表示する。通知の確認を完了した扱いにはしない。

## 定期確認

毎日 03:23 UTC（日本時間12:23）と手動実行時にも同じ集計を行う。手動実行で通知も確認する場合は main を選ぶ。
vendor は現行の UPSTREAM.json と lockfile の双方に記録があり、出典・コミット・実ファイルの両ハッシュが揃うことを確認する。
更新時には記録の repository と commit で上流の公開情報を確認し、localPatches が同梱版に与える影響を確認する。旧版の保管ファイルは対象外。

配備用 Node.js と PostgreSQL 16・18 のタグを確認し、定期・手動実行ではレジストリのダイジェストを images.txt に保存する。
前回と変わった場合は上流の更新内容と再ビルドの要否を確認する。取得できなければジョブが失敗する。
これは照会時点のタグの記録であり、稼働中のイメージの証明ではない。追加のOSパッケージや開発用サービスは含めない。
