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

## 正式リリース前の期限管理（C-11b）

通常は development。正式リリース前に main で Dependencies を手動実行し、enforce を選んで判定を試す。
Actions のリポジトリ変数 DEPENDENCY_POLICY を release にすると、main 更新時・定期・main の手動実行で強制判定する。
手動実行でチェックを外しても release 設定は維持される。PRやタグでは通知を取得しない。
リリースする main のコミットで、強制判定の成功を確認する。このワークフロー自体には配布を停止する機能はない。

[対応待ち一覧](vulnerabilities.json) は配列。空配列は未登録を意味し、通知0件の証明にはならない。
未解決の通知ごとに同じ GHSA 番号をまとめ、最も早い通知作成日と最も高い重大度を用いる。
日付は UTC の YYYY-MM-DD。found は最初の発見日で、通知作成日より後にずらさない。
due は発見日から Critical 7日以内、High 30日以内。期限当日は有効。解消した記録は一覧から取り除く。

以下は架空の記入例。延長しない場合は extension を省く。延長時は元の期限を保持し、POの承認を確認してから新期限・理由・承認した役割を記載する。
承認の事実はレビューで確認する。公開する理由に機密情報を含めない。

```json
[
  {
    "id": "GHSA-test-1234-5678",
    "found": "2026-01-01",
    "due": "2026-01-08",
    "reason": "更新版の検証中",
    "extension": { "due": "2026-01-10", "reason": "互換性の再確認", "approvedBy": "PO" }
  }
]
```

未登録、期限超過（解消後の残存記録を含む）、不正な期限・延長、重複、取得失敗は開発中は警告し、release では失敗させる。
有効化と定期実行の成功を確認するまで #204 の正式リリース前の受入は完了しない。
