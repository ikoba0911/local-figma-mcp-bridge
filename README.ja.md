# Local Figma MCP Bridge

[English](./README.md) | 日本語

Figma Plugin とローカル MCP サーバを経由して、現在開いている Figma ファイルを読み取るための非公式ローカル MCP ブリッジです。

Local Figma MCP Bridge は、意図的に小さく、ローカルファーストで、読み取り専用に保っています。現在の Figma 選択範囲を確認し、ローカル開発のために書き出すことに特化しています。

このプロジェクトはローカル開発と実験を目的としています。Figma とは提携しておらず、Figma による承認・後援を受けたものではありません。

```text
MCP client
  -> local MCP server (stdio)
  -> WebSocket bridge (localhost:8787)
  -> Figma Plugin UI
  -> Figma Plugin main thread
  -> currently open Figma file
```

## できること

- Figma Plugin がローカル MCP サーバに接続されているか確認する
- 開いている Figma ファイルと現在ページの基本情報を取得する
- 選択中ノードの構造、サイズ、位置、色、レイアウトメタデータ、子ノードを要約する
- 選択中ノードを `SVG` または `PNG` として書き出す

## 位置づけ

このプロジェクトは、意図的に小さく、読み取り専用に保っています。

複数ファイル操作や AI による Figma 編集まで扱う広い Figma MCP ブリッジとは異なり、Local Figma MCP Bridge は「現在選択している Figma ノードを確認し、必要に応じて `SVG` / `PNG` として書き出す」ことに特化しています。実装やレビューのためにデザイン情報だけを参照したい場合に、挙動を理解・監査しやすい構成です。

### やらないこと

- MCP client から Figma ファイルを編集すること
- Figma ノードの作成、削除、グループ化、移動
- 複数の Figma ファイル接続を管理すること
- 現在の選択範囲だけで足りる場面で、ファイル全体をデフォルトで読み取ること

## プライバシーとデータの扱い

このツールは、Plugin が実行されている Figma ファイル内のデザインデータにアクセスできます。

Figma からローカル MCP サーバへ送信される可能性があるデータは次のとおりです。

- ルートファイル名、ページ名、ページ ID、Figma file key などのファイルメタデータ
- ノード ID、名前、寸法、位置、色、エフェクト、レイアウトプロパティ、子階層などの選択中ノードのメタデータ
- base64 エンコードされた `SVG` または `PNG` の選択範囲書き出しデータ。この中には画像、テキスト、アイコン、製品 UI、顧客データ、その他の機密デザイン情報が含まれる可能性があります。

デフォルトでは、Figma プラグインはこのデータを `ws://localhost:8787` のローカル MCP サーバに WebSocket で送信します。サーバは上記のデータをツールの結果として、リクエスト元の MCP クライアントに標準入出力（stdio）で返します。デフォルトではどちらの通信もローカルで行われ、プラグインのマニフェストでは本番環境での外部ドメインへのネットワークアクセスを許可していません。

クライアントやその設定によっては、ツールの結果が保存されたり、リモートのモデルプロバイダーへのリクエストに含まれたりすることがあります。機密情報を含む Figma ファイルで使う前に、クライアントが利用するモデルプロバイダーと、ツールの結果の送信・保存に関する設定を確認してください。

非公開のデザインファイルで使う場合は、ファイル所有者または所属組織から必要な許可を得てください。明示的な許可なく、書き出したデザインアセット、顧客制作物、内部 UI、ファイル由来のサンプルデータを公開しないでください。

## セキュリティ上の注意

- このブリッジはローカル開発用です。`FIGMA_BRIDGE_HOST` や `8787` ポートを public network に公開しないでください。
- このブリッジに接続した MCP client は、選択中の Figma ノードメタデータや書き出しデータを要求できるものとして扱ってください。
- このプロジェクトは write tool を提供しません。現在の選択範囲の確認と書き出しのみを目的としています。
- MCP サーバは Web の `Origin` ヘッダを拒否し（Figma Plugin UI iframe が送る `Origin` なし、または `Origin: null` のみ許可）、`FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` が設定されていない限り非ループバックの `FIGMA_BRIDGE_HOST` を拒否します。ただし、任意の Web ページ上の sandboxed iframe（例: `<iframe sandbox="allow-scripts">`）も `Origin: null` を送信できるため、トークン未設定時は `Origin` 検証だけでは同一マシン上のブラウザから `ws://localhost:8787` へ接続され、既存の Plugin 接続の上書きや偽装レスポンスの注入を受けるリスクを防げません。
- MCP サーバ側で `FIGMA_BRIDGE_TOKEN` を設定し、Figma Plugin UI の `Bridge token` 欄に同じトークンを入力しない限り、WebSocket client は認証されません。同一マシン上で Web ブラウザを使う場合は `localhost` であっても `FIGMA_BRIDGE_TOKEN` の設定を強く推奨します。あわせて、信頼できるマシン上でのみ実行し、host は `localhost` に固定してください。
- 実際の Figma 書き出しアセット、`.env` ファイル、access token、ログ、生成された scratch output を commit しないでください。

## 前提条件

- Node.js >= 22（npm を含む）
- Figma Desktop（ローカル開発用 Plugin を manifest からインポートするために必要）

## セットアップ

```bash
npm install
npm run build
```

## Figma Plugin の読み込み

1. Figma Desktop を開く
2. `Plugins > Development > Import plugin from manifest...` を選ぶ
3. `packages/figma-plugin/dist/manifest.json` を選択する
4. `Local Figma MCP Bridge` を実行する
5. ローカル MCP サーバが起動すると、Plugin UI が自動的に接続します

### `Disconnected` と表示される場合

stdio 型の MCP client（Codex や Claude Desktop など）は、設定して起動すると通常 `packages/mcp-server/dist/index.js` を自動的に立ち上げ、`localhost:8787` で WebSocket ブリッジを開始します。

- UI が `Disconnected` のままの場合は、まず MCP client が起動しており、このサーバが設定されているかを確認したうえで、Plugin の自動再接続を待ってください（または `Reconnect` をクリックしてください）。
- MCP client を使わずに単体で起動・動作確認したい場合のみ、手動でサーバを起動してください。

```bash
npm run dev:mcp
```

> **注意:** MCP client がすでにこのサーバを起動している状態で `npm run dev:mcp` を同時に実行しないでください。デフォルトでは両方のプロセスが `8787` ポートを使用しようとするため、ポート競合（`EADDRINUSE`）が発生します。

## MCP Client 設定

stdio server をサポートする MCP client であれば、このブリッジを利用できます。ビルド済み MCP サーバを MCP client の設定に追加してください。以下は Codex での設定例です。

```json
{
  "mcpServers": {
    "local-figma": {
      "command": "node",
      "args": ["/absolute/path/to/packages/mcp-server/dist/index.js"],
      "env": {
        "FIGMA_BRIDGE_PORT": "8787"
      }
    }
  }
}
```

### 環境変数とポート設定

MCP サーバ側の任意の環境変数:

- `FIGMA_BRIDGE_HOST`: WebSocket host. Defaults to `localhost`. Non-loopback hosts (anything other than `127.0.0.1`, `::1`, or `localhost`) require both `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK=1` and a valid `FIGMA_BRIDGE_TOKEN` before the server will start.
- `FIGMA_BRIDGE_PORT`: WebSocket port。デフォルトは `8787`。
- `FIGMA_BRIDGE_TOKEN`: Shared token, optional on loopback and required for non-loopback. When set, WebSocket clients must authenticate with an initial `{"type":"auth","token":"<value>"}` message after connecting (enter the same token in the Figma plugin UI's `Bridge token` field, persisted locally via `figma.clientStorage`). Passing `?token=<value>` as a WebSocket query parameter is deprecated and kept temporarily for backward compatibility (logs a deprecation warning on `stderr`).
- `FIGMA_BRIDGE_ALLOW_NON_LOOPBACK`: Set to `1` to opt into non-loopback binding. Restrict access with a firewall and use transport protection such as TLS.

> **重要:** Figma Plugin は現在 `packages/figma-plugin/src/ui.ts` で接続先が `ws://localhost:8787` にハードコードされており、`packages/figma-plugin/src/manifest.json` でも `http://localhost:8787` と `ws://localhost:8787` のみ許可しています。さらに `packages/figma-plugin/src/ui.html` の `connect-src` もループバックホスト（`ws://localhost:*`、`ws://127.0.0.1:*`、`ws://[::1]:*`）のみ許可しています。MCP サーバ側だけで `FIGMA_BRIDGE_HOST` や `FIGMA_BRIDGE_PORT` を変更しても、Plugin は `Disconnected` のまま接続できません。

ホストやポートを変更する場合は、以下の手順を行ってください。

1. `packages/figma-plugin/src/ui.ts` の `bridgeUrl` を `ws://<host>:<port>` に合わせて更新する
2. `packages/figma-plugin/src/manifest.json` の `networkAccess.devAllowedDomains` に `http://<host>:<port>` と `ws://<host>:<port>` を設定する
3. `localhost`、`127.0.0.1`、`[::1]` 以外のホストを使う場合は、`packages/figma-plugin/src/ui.html` の Content Security Policy `<meta>` タグにある `connect-src` ディレクティブにもカスタムホストを許可するよう更新する（デフォルトでは `ws://localhost:*`、`ws://127.0.0.1:*`、`ws://[::1]:*` のみ許可されています）
4. `npm run build:figma`（または `npm run build`）で Plugin を再ビルドする
5. Figma Desktop で Plugin を再起動する（manifest のネットワーク許可を変更した場合は `packages/figma-plugin/dist/manifest.json` を再インポートしてください）
6. MCP client の設定（または `npm run dev:mcp` 実行時の環境変数）で、同じ `FIGMA_BRIDGE_HOST` / `FIGMA_BRIDGE_PORT` を指定する

## MCP Tools

- `figma_status`: Figma Plugin ブリッジの接続状態を確認し、WebSocket URL・接続可否・最終接続時刻を返す
  - パラメータ: なし
- `figma_file_info`: 開いている Figma ファイルと現在ページの基本情報を取得する
  - パラメータ: なし
- `figma_get_selection`: 選択中の Figma ノードの JSON 要約を返す
  - パラメータ:
    - `depth`（任意、整数 `0`〜`5`、デフォルト: `2`）: 子ノードをたどる最大階層数
- `figma_export_selection`: 現在の Figma 選択範囲を base64 エンコードされた `SVG` または `PNG` として書き出す（Figma 上で 1 つ以上のノードを選択している必要があります）
  - パラメータ:
    - `format`（任意、`"SVG"` | `"PNG"`、デフォルト: `"SVG"`）: 書き出し形式
    - `scale`（任意、数値 `0.1`〜`4`、デフォルト: `1`）: 書き出し倍率（`PNG` 書き出し時に適用）

## Figma Manifest のネットワークアクセス

Plugin manifest では次の設定を使っています。

```json
{
  "networkAccess": {
    "allowedDomains": ["none"],
    "devAllowedDomains": ["http://localhost:8787", "ws://localhost:8787"]
  }
}
```

これにより、本番用のネットワークアクセスを無効にしたまま、ローカル開発用ブリッジだけを許可しています。このプロジェクトを変更してリモートサービスにデータを送信する場合は、manifest、ドキュメント、privacy policy、ユーザー同意フローを適切に更新してください。
