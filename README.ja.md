<div align="center">

<img src="web/assets/logo.svg" width="72" height="72" alt="Agent Workbench logo" />

# Agent Workbench

**Coding Agent のペルソナ・ルール・ローカル会話を一元管理。**

[English](README.en.md) · 日本語 · [简体中文](README.md)

</div>

agent-purge のペルソナ設定に、Codex Session Patcher の会話検出・編集・クリーンアップ・復元を統合したワークベンチです。ペルソナ設定と既存の会話データは独立しています。

## クイックスタート

**Node.js 20+** が必要です。会話操作には **Python 3.9+** も必要です。Python 標準ライブラリのみを使用し、npm の実行時依存はありません。

リポジトリのルートで実行します。

```bash
node bin/agent-workbench.mjs web
# ウィンドウを開かずに起動
node bin/agent-workbench.mjs web --no-open
```

既定のアドレスは `http://127.0.0.1:7788`。初回起動だけでツール設定や会話が自動変更されることはありません。

現在のソースからコマンドをインストールする場合：

```bash
npm install -g .
agent-workbench web
```

新しいパッケージ名とコマンドは `agent-workbench`。旧 `agent-purge` コマンドも使えます。データは引き続き `~/.agent-purge/`、環境変数は `AGENT_PURGE_*` です。GitHub URL、旧配布ファイル名、管理マーカー、`/purge` は維持します。同名の別パッケージを使わないよう、新しい名前での公開まで npm 更新は無効です。今回の改名で新しい npm パッケージが公開されるわけではなく、旧公開版と現在の統合版は同一ではありません。

## ワークスペース

| 画面 | 機能 |
|---|---|
| コンソール | 全体 / ツール別のペルソナ、モード、適用チャネル |
| ペルソナ | Markdown の作成・編集・インポート |
| 会話管理 | キーワード検出、助手返信の編集、選択したユーザー入力のクリア、AI 改稿、推論削除、Diff、復元 |
| ルールファイル | プロジェクト / グローバルの管理ブロック、プレビュー、原本復元 |
| 検証とログ | ツールの対応状況、チャネル状態、検証記録 |
| 設定 | 外観、デスクトップ動作、WebDAV、会話キーワード・AI・既定の清理項目 |

## 会話管理

Codex / Claude Code の JSONL と OpenCode の SQLite に対応します。メイン会話のみ表示し、子 agent のファイルは削除しません。名前があれば実際の名前、なければ完全な ID を表示します。

最初は今日と昨日に更新された会話のメタ情報だけを読み込み、折りたたまれた日付グループを開くと検出します。古い会話を検索・検出するには先に追加読み込みします。

1. 会話を開き、検出された助手返信を選択します。未検出の返信も「すべての会話」から手動追加できます。
2. 置換文を入力するか、個別編集 / AI 改稿で下書きを作成します。空の置換文はメッセージ構造を残して本文をクリアします。
3. ユーザー入力は個別に本文をクリアできます。添付、ツール結果、後続の返信は保持します。
4. 推論削除の設定を確認し、Diff をプレビューしてからバックアップ付きで適用します。
5. 復元は会話バックアップ一覧から実行します。復元前の状態も保存します。

**推論削除は既定で有効で、返信の選択範囲に関係なく会話全体に作用します。** 件数は推論記録または thinking を含むメッセージ数で、通常の対話件数ではありません。選択した本文だけを変更する場合は無効にします。

変更プレビューには検出項目と手動追加項目だけを表示します。すべての会話は新しいターンから折りたたんで表示し、各ターン内はユーザー → 助手の順です。全文検索に対応し、展開時だけ本文を描画します。

AI 接続情報は設定画面に集約しています。検出自体はローカル処理です。接続テストと AI 改稿だけが設定済み API を呼び出し、改稿時は選択した返信と直前最大 5 件のユーザー / 助手テキストを送信します。推論、ツール結果、会話全体は送りません。生成文は適用前の下書きです。

## ペルソナとルール

```bash
agent-workbench ls
agent-workbench use <id>
agent-workbench mode append
agent-workbench use <id> --for codex
agent-workbench codex --mode append
agent-workbench status
```

モードは `replace` / `strict` / `append` / `off`、チャネルは常駐 `install`、PATH `shim`、会話内 `slash`、プロジェクト `project` です。対応範囲はツールごとに異なり、ペルソナの対応範囲と会話形式の対応範囲も別です。

[CLI リファレンス](docs/reference/cli.md)・[対応表](docs/reference/support.md)・[会話ガイド](docs/guide/sessions.md)を参照してください。旧ドキュメント中の `agent-purge` は有効な別名です。

## データと復元

- `AGENT_PURGE_HOME` で保存先を変更できます。改名に伴うデータ移動は不要です。
- 会話設定は `session-settings.json`。旧 `~/.codex-patcher/config.json` から対応設定を取り込みますが原本は変更しません。
- 会話バックアップは `session-backups/`。**クリア前の原文がバックアップに残ります。**
- API Key は UI に返しません。空欄は既存値を保持し、明示的なクリアで削除します。
- 外部更新があれば再読込・再プレビューが必要です。書き込み前に会話生成を止めると競合を減らせます。
- `AGENT_PURGE_PYTHON` と `AGENT_PURGE_OPENCODE_DB` で Python / DB を指定できます。環境変更後は再起動します。
- WebDAV はペルソナ設定用です。会話のバックアップと復元はローカルで行います。

`pause` / `resume` はペルソナの適用を制御し、`clean` は管理チャネルを元に戻します。会話編集の復元とは別操作です。`clean` 後に `npm uninstall -g agent-workbench` でローカル導入分を削除できます。データの永久削除には `self-uninstall --yes` が必要です。

## 開発と検証

```bash
npm ci --ignore-scripts
npm test
python3 -m unittest discover -s test -p 'session_engine_test.py'
npm run check:repo
npm run build
npm run test:package
npm run docs:build
```

テストは一時 HOME とローカル AI mock を使います。変更後はバックエンドを再起動します。詳細は[開発ガイド](CONTRIBUTING.md)と[中国語 README](README.md)を参照してください。

## 免責事項とコンプライアンス

- **正当な権限下での利用**: 適用される法令およびエージェントやモデルの利用規約を遵守し、不正アクセスや違法行為には使用しないでください。
- **導入前のリスク評価**: プロンプトの変更はモデルの挙動やツール実行傾向に影響します。重要な環境では事前にテストを行ってください。
- **現状有姿（AS-IS）での提供**: ソフトウェアは [MIT LICENSE](LICENSE) に基づき無保証で提供されます。詳細は [docs/LEGAL.md](docs/LEGAL.md) をご確認ください。

## ライセンスとコミュニティ

ライセンス：[MIT LICENSE](LICENSE)。法的事項の詳細は [docs/LEGAL.md](docs/LEGAL.md) に記載されています。

[LINUX DO](https://linux.do) コミュニティ、および問題報告や機能改善に貢献してくださったすべての利用者に感謝いたします。
