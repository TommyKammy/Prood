# Issue 199 第5N-12a　プロジェクトメッセージの拒否

[第5N-9の照合表](issue199-5n9-operations.md)で「応答のみ」とした57操作から、実在する対象と権限の条件を確認できた7操作を[拒否試験台帳](../scripts/rejection-contracts.mjs)に登録した。

| 拒否する主体・条件 | 操作 | 監査対象 | 理由 |
|---|---|---|---|
| 閲覧できるが書き込めない閲覧者 | 投稿、返信、投稿へのリアクション追加 | プロジェクト | FORBIDDEN |
| 投稿者本人でも管理者でもないメンバー、現行版を指定 | 投稿編集、投稿削除 | 投稿 | NOT_AUTHOR |
| 返信者本人でも管理者でもないメンバー、現行版を指定 | 返信編集、返信削除 | 返信 | NOT_AUTHOR |

[契約試験](../tests/contracts/phase30b-project-messages.test.ts)では各要求の前後で投稿・返信・リアクション・添付・タスク関連表と[共通比較対象](../tests/contracts/rejected-write.ts)を照合する。403と拒否監査 `project.message.write.denied` 1件を確認し、主体・操作・対象・理由を検査する。書き込み権限の判定時点では投稿や返信が未解決のため、要求中のIDを監査対象に使わない。

SQLiteとPostgreSQL 18で各7操作を照合済み。残る50操作の判定は[第5N-12b](issue199-5n12b-permissions.md)に記載。特に[スケジュール削除](../tests/contracts/stage4-24-schedules.test.ts)の並行削除で許容する404・409は権限拒否の根拠に含めない。実在する対象と権限の異なる主体を用いる試験を別に確認する。
