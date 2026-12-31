# Prood

## ローカル開発

Node.js 26.13.0 以上 27 未満と pnpm 10.34.9 を使用します。CI と同じバージョンは [.node-version](.node-version) で確認できます。リポジトリ直下で実行してください。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` はビルド後、サーバーに限り `NODE_ENV=development` を指定します。既定の接続先は http://127.0.0.1:3000/ です。開発専用のDBとローカル接続を使ってください。ビルド済みのサーバーを直接起動する場合と初期設定の例です。

```sh
NODE_ENV=development node apps/server/dist/index.js
# 別のターミナルで、初期管理者を登録する場合
NODE_ENV=development pnpm admin bootstrap-token --ttl-minutes 15
```

## 配備

**DB v70 への更新時は既存のMCPクライアントも管理者による再許可が必要です。** [移行・緊急停止の手順](docs/mcp-control.md)と[ツール別の返却項目](docs/mcp-outputs.md)を確認してください。

`NODE_ENV` が厳密に `development` または `test` の場合だけ開発・試験用の既定値を使えます。未設定・空文字・未知の値を含むその他の環境には本番の検査を適用します。認証には環境ごとに生成した32文字以上の `PROOD_AUTH_SECRET` が必要です。AIのAPIキーやGitHub Webhookの秘密値を保存・復号する場合は独立した `PROOD_AI_ENCRYPTION_KEY` も設定してください。

既存環境の更新前に設定とバックアップを確認してください。以前に開発用の代替鍵で保存したAIの資格情報やWebhookの秘密値は、新しい鍵では復号できません。必要に応じてAIの資格情報を再登録し、Webhookの秘密値を再発行してGitHub側も更新してください。認証用の鍵を変更すると再ログインが必要になる場合があります。

[配備・復元手順](docs/deployment-and-recovery.md) · [利用範囲と構成](docs/project-profile.md)
