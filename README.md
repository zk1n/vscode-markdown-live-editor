# Markdown Live Editor for Visual Studio Code

Markdown Live Editor は、通常の Markdown ファイル（`.md`）を編集しながら、見出しや強調などの表示をその場で確認できる VS Code 拡張です。ファイルは Markdown のまま保存され、通常のテキストエディターでも開けます。

## 主な機能

- 見出し、強調、取り消し線、インラインコード、リスト、チェックボックス、引用、単純なリンクの Live Preview
- GFM表のセル編集、行・列・配置の操作
- 画像表示、ファイル選択・画像貼り付け・ドロップによる挿入
- Live Editor内の検索・置換（Ctrl+F / Ctrl+H）と、サイドバーでのワークスペース・開いているエディターの検索・置換
- Markdownリンクのhover previewとCtrl+クリック移動
- 見出し区切りの入力補助と構造余白表示。通常本文・手動の空行は保持
- 編集箇所の Markdown 記法を表示しながらの入力
- 日本語入力、保存、元に戻す・やり直す
- 見出しを一覧し、本文へ移動できる Markdown Outline
- LF / CRLF、Tab・インデント設定への対応
- VS Code のテーマに合わせた表示と Custom CSS

## インストールと更新

[GitHub Releases](https://github.com/zk1n/vscode-markdown-live-editor/releases)から、拡張が動く環境のOSとCPUに合う `.vsix` を取得します。VS Codeのコマンドパレットで **Extensions: Install from VSIX...** を選び、ファイルを指定してください。拡張IDは `zcw.vscode-markdown-live-editor`、対応するVS Codeは1.120.0以降です。

GitHubから手動導入した版は既定で自動更新されません。試用版と同じバージョンが表示されていても、正式版のVSIXを入れ直し、VS Codeのウィンドウを再読み込みしてください。

対象別VSIXにはワークスペース検索用のripgrepが含まれます。汎用VSIXではファイル内検索・置換を利用できますが、ワークスペース全体は検索できません。WSL、SSH、コンテナ内で拡張を動かす場合は、接続先のOSとCPUに合うVSIXを選んでください。

## 使い方

1. 拡張をインストールし、`.md` ファイルを開きます。
2. エディターのタブから **Reopen Editor With...（エディターを再度開くアプリケーションの選択）** を選び、**Markdown Live Editor** で開きます。
3. 本文を編集し、通常どおり保存します。見出しへの移動には Explorer の **Markdown Outline** を使えます。

通常のテキスト編集に戻す場合も、同じメニューからテキストエディターを選択します。Ctrl+F / Ctrl+HはLive Editor内で検索・置換を開きます。サイドバーの「検索」ではワークスペースまたは開いているエディターの検索に切り替えられます。表・画像操作は対象上の右クリック、Shift+F10、コマンドパレットから利用できます。

## 表と画像の操作

表のセルをクリックして直接編集します。Tab / Shift+Tabでセル移動、Enter / Shift+Enterで上下のセルへ移動し、Ctrl+EnterまたはEscで表の外へ出ます。Home / Endはセル内容の先頭・末尾です。セルの右クリックから行列操作・配置変更・source表示切替ができます。

画像はクリックしてalt・path・titleをMarkdownとして編集します。挿入したPNG / JPEG / GIF / WebPは、保存済み文書に隣接する`attachments`へ一意な名前でコピーします。設定`vscodeMarkdownLiveEditor.attachmentFolder`で単一フォルダー名を指定できます。挿入のUndoは添付ファイルを削除しません。画像形式のclipboardが利用できない場合は「画像ファイルを挿入・置換」を使ってください。画像上のメニューではその画像を置換します。

保存済みの単体文書は、workspaceへの登録なしで親directory内の画像・リンクを利用できます。未保存文書の画像操作は標準Save Asへ進み、取消では本文・添付を変更しません。read-only、Trust、URIの能力に応じて資源操作を制限します。ドライブroot直下は全rootの許可を避け、資源操作を制限します。境界外の参照は拒否します。外部画像は既定で無効です。信頼済みワークスペースで`vscodeMarkdownLiveEditor.allowRemoteImages`を有効にするとHTTPS画像を読み込み、画像提供元へ通信が発生します。外部リンクのhoverではページを自動取得しません。

## 表示のカスタマイズ

`vscodeMarkdownLiveEditor.customCss` 設定で CSS を追加できます。信頼済みワークスペースでは、ルートの `.vscode/markdown-live-editor.css` も使用できます。

Live Preview は Markdown の一部の記法に対応しています。対応していない記法は、そのままテキストとして編集できます。

## プライバシー

Markdown ファイルを保存形式として使用し、専用のデータベースは必要ありません。テレメトリーを収集せず、編集に外部ネットワーク API は必要ありません。

## License

[MIT](LICENSE)
