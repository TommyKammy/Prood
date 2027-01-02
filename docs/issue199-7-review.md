# #199 第7段階　横断レビューとローカル統合検証

[第6段階の判定表](issue199-6-acceptance.md)の範囲を、基準 `3e50945c661c645efeb1ce545112f500bfc86938` から `ab02bb398f017b582858a674b96eee3e5788f01f` までで確認した。第5C〜5Vの製品コードは22ファイル。第6段階のコミットは文書のみ。Node.js 26.13.0、SQLite、隔離した PostgreSQL 18 を使用した。

## レビューの重点

- [添付](../packages/application/src/attachments.ts)の削除・復元ではキーの内容不一致を先に判定し、再送時も現在の所有対象へのアクセスを確認してから結果を返す。[再送試験](../tests/contracts/stage3-17-attachments.test.ts)で許可後の所属解除と、既存状態・拒否監査を確認した。
- [ポートフォリオ](../packages/application/src/work/portfolios-use-cases.ts)の一括変更は最初の書込み前の403で拒否記録を残す。先行処理が成功済みなら後続の失敗で一括ロールバックする。拒否記録には案件の一覧を含めない。
- [管理操作](../packages/application/src/work/admin-use-cases.ts)、[メッセージ](../packages/application/src/work/project-messages-use-cases.ts)、[リアクション](../packages/application/src/work/task-reactions-use-cases.ts)では、操作別拒否理由と書込み時のロック条件を確認した。所属・対象・本人の条件ごとに、記録すべき拒否と監査増分なしを区別した。
- [照合処理](../scripts/check-rejection-evidence.mjs)では成功した試験のファイル・試験名・操作・応答を両DBで対応付ける。拒否監査なしを明示した検査と、監査未検査を区別する。読取の個別検査は別に確認した。

## 実行結果

| 検査 | SQLite | PostgreSQL 18 |
|---|---:|---:|
| 制御試験の契約ファイル | 649成功、6対象外 | 655成功 |
| 制御試験に同梱された単体ファイル | 415成功 | 415成功 |
| 分岐実行数 / 計測対象 | 24,744 / 33,291（74.32%） | 25,083 / 33,576（74.70%） |
| 読取照合用48ファイル | 456成功、5対象外 | 461成功 |
| PostgreSQL実コマンドのバックアップ・復元 | 対象外 | 1成功 |

単体試験全体は148ファイル1,624件成功。制御試験内の単体415件と重複する。読取・再送の実行も契約試験の再実行を含み、各行は合算しない。SQLiteで対象外の6件はPostgreSQLの行セキュリティ、ロック中の結果取得、LISTEN/NOTIFY、txid、認可コンテキスト、カスタムフィールド同時更新。いずれもPostgreSQLで成功した。

## 受入条件別の根拠

1. ビルド、型、境界、直接書込み、標準検査、監査台帳、基準SHAとの差分検査が成功。431操作の未登録0、監査329種の未対応0。内部16種は両DBで照合。機械判定は `needs-review` で、全件適合を表さない。
2. 期限変更依頼の閲覧者拒否・許可後の降格再送を3モードで確認。[5Tの158操作](issue199-5t-operations.md)は新しい両DBの記録から再生成して一致。5N-20は下記の拒否照合に含む。
3. [5N-8](issue199-5n8-replay.md)の24操作は同表が直接参照する7試験ファイルで各DB139件成功。これはファイル全体の件数。権限変更後の再送と元記録の版順序は各契約試験の検査による。5N-6bの自動照合とは区別した。
4. [5U](issue199-5u-review.md)と[5V](issue199-5v-review.md)の読取32組は共通比較12組と個別試験20組。5N-6cの再送拒否は5N-6bの検査と併せて確認。必須監査の項目は各試験の期待値で判定した。
5. [5Uの判定表](issue199-5u-operations.md)も再生成一致。比較あり13操作の指定条件のみを採用し、共通比較未確認136操作は[リリース前課題](https://github.com/TommyKammy/Prood/issues/293)で扱う。
6. [保守CLI](../tests/contracts/phase33d2-maintenance.test.ts)の実行者・権限・計画・監査失敗と正常実行、[定時処理](../tests/unit/worker-retention-sse.test.ts)の有効・無効・停止後、配送先未設定時の取得停止を確認。追加の[復元試験](../tests/contracts/issue199-pg-cli.test.ts)は初回にホストの一時パスをコンテナから参照できず失敗した。試験用ラッパーで入出力をストリーム転送し、実際の pg_dump と pg_restore で再実行して成功。製品コードの変更なし。
7. [拒否・成功の両DB照合](../scripts/run-rejection-evidence.mjs)は拒否176条件（141操作、91イベント）、成功16条件、権限131条件（104操作）、再送23条件で各不足0。権限条件のうち[所属外35操作](issue199-5n16-audit.md)と[権限台帳](../scripts/control-permission-checks.mjs)を操作・応答・監査増分ゼロで突合し、同じ操作群の所属内27条件（4＋13＋10）も確認した。これで5N-20の62条件に対応する。
8. [#293](https://github.com/TommyKammy/Prood/issues/293)の引き継ぎ範囲は変更なし。

## 再確認手順

ビルド後、専用の PostgreSQL 18 の DATABASE_URL を設定して実行する。制御試験の記録は coverage/controls-{sqlite,postgres}/assessment.json に保存される。判定には同一HEADの記録を使う。

```sh
set -e
PROOD_TEST_DB=sqlite pnpm test:controls
PROOD_TEST_DB=postgres pnpm test:controls
node scripts/control-assessment.mjs --paired
node scripts/run-rejection-evidence.mjs
```

読取は[5Tの手順](issue199-5t-review.md)で両DBのトレースを取得し、同じ記録で[5Uの照合](issue199-5u-review.md)も実行する。実コマンドの試験は[5Dの手順](issue199-coverage-review.md)に従い互換クライアントを別途用意する。

**第7段階のローカル判定は合格。** 指定範囲に修正が必要な問題は確認しなかった。第8段階でPRとマージ後のmainについて、それぞれのSHA・CI実行URL・分岐記録を追記して最終判定する。#199 は未完了。
