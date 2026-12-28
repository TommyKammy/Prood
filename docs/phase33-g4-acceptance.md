# Phase 33-G4-5　依存管理の開発段階の受入確認

対象は [#204](https://github.com/TommyKammy/Prood/issues/204) の開発段階と [PR #236](https://github.com/TommyKammy/Prood/pull/236) のマージ先 3420f6f2。
[main CI](https://github.com/TommyKammy/Prood/actions/runs/52195922807) は全25ジョブ成功。2026-12-28 時点で開発段階の4項目中3項目を確認した。

| 受入基準 | 判定と根拠 |
| --- | --- |
| PRの結果参照と変更のない期間の定期実行 | 一部確認。[PR](https://github.com/TommyKammy/Prood/actions/runs/52193970911) と [main](https://github.com/TommyKammy/Prood/actions/runs/52195922850) に dependency-inventory あり。初回の schedule イベントは確認待ち |
| vendor と配備用イメージ | main の成果物で11件すべての出典とハッシュ一致を確認。[対象と対象外](dependency-policy.md#定期確認) を明記 |
| 通知と取得失敗の区別 | [テスト](../scripts/dependency-policy.test.mjs) 8件成功。見本で空・未登録・取得不能を判別。main の notices は状態不明の警告を記録 |
| 判断する役割 | [プロジェクト概要](project-profile.md) にPOと明記 |

Linuxの成果物は導入214件、配布148件。G4-1のmacOSとの差は開発用の esbuild・Rollup のプラットフォーム別パッケージと fsevents に限られる。
本番分類143件から漏れるWeb配布5件を含め、配布集合は一致した。

通知の読み取り用 DEPENDABOT_ALERTS_READ は未設定。ジョブ成功を通知0件とは解釈しない。
[設定手順](dependency-policy.md) に従って実データでの取得と定期実行の成功を確認するまで、開発段階全体の受入は保留する。
正式リリース前の強制判定は無効のまま維持する。

[main の手動実行](https://github.com/TommyKammy/Prood/actions/runs/52197748222) は成功。
成果物の inventory.json は main 更新時と一致し、images.txt に Node.js と PostgreSQL 16・18 の3タグのダイジェストを確認した。通知は同じ警告となった。
手動実行は定期実行と共通の処理を確認するために用い、スケジュールによる起動実績には数えない。
