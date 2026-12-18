# Changelog

## 0.2.2

- Hide the development-only diagnostic mode from installed extension settings. Editor behavior is unchanged.

## 0.2.1

- Changed the Marketplace display name to Markdown Live Editor for Visual Studio Code. The extension ID and editor behavior are unchanged.

## [0.2.0] - 2026-12-11

### 追加・改善

- Live Editorを開いたまま、ファイル内の検索・置換（Ctrl+F / Ctrl+H）と、サイドバーでワークスペースまたは開いているエディターの検索・置換ができます。結果のプレビュー、対象の確認、現在の一致の強調表示に対応しました。
- GFM表のセルを直接編集し、行・列の追加、削除、配置の変更ができます。画像はファイル選択、貼り付け、ドラッグ＆ドロップで挿入できます。
- Markdownリンクのプレビュー、ミニマップ、行番号からの行選択を追加しました。
- 見出し入力時は既存の空行を残します。既存ファイルの表示では見出し直後の最初の空行だけを詰め、Markdown本文は変更しません。
- 保存、元に戻す／やり直す、分割エディター、LF／CRLFとShift_JISの扱いを改善しました。

### インストールと更新

- 対象はVS Code 1.120.0以降です。GitHubからVSIXを手動導入した場合は既定で自動更新されません。
- 試用版が同じ `0.2.0` と表示されていても、正式版のVSIXを入れ直し、VS Codeのウィンドウを再読み込みしてください。
- 汎用VSIXでもファイル内検索・置換は使えます。ワークスペース全体の検索にはOSとCPUに合うVSIXを選んでください。

## 0.2.0 UX sixth review — 2026-09-16

- 構造空行への隠れたcaretと単独削除を保護し、空ATX見出し・終端記号を修正。
- 表ヘッダーの選択色、4.75emから伸びる列幅、表内横scroll、四方向の追加/削除帯と不完全なsourceからの復帰。
- 画像source編集中の実測高さを維持し、本文折り返し・source行番号・gutterの行選択を追加。
- 標準Settingsで表示を調整し、Keyboard Shortcutsで既存表コマンドを変更可能。表示設定は本文を変更しない。
- リンクpreviewの500ms応答・移動経路・参照先version確認、editor内ミニマップとhover時の枠、検索件数幅と説明の寿命を改善。
- インストール後の表示名に第六レビュー識別子を付けたHumanレビュー候補。正式受入・releaseは別途。

## 0.2.0 UX fifth review — 2026-09-14

- 表後方で累積するクリック位置ずれと、折り返したセル内のhitを修正。専用余白・本文とcellの寸法を維持する。
- 表外から直接使える18px追加帯と緩衝領域。drag終了や右clickで誤追加せず、文書全置換時の古い帯を除去する。
- ミニマップを上詰めの小さな密度にし、thumbの把持位置を保ってdragする。
- 検索・置換の入力枠を共通列で整列。本文・表へfocusを移した後も検索Escを優先し、最新caretを保持する。
- 拡張所有tooltipとリンクpreviewを上側優先・14px間隔で配置し、必要時に高さ制限と退避を行う。
- Humanレビュー用候補。IME／ATOK・実OS操作・正式受入は未実施。

## 0.2.0 UX fourth review — 2026-09-14

- フローティング検索をシェブロンとテーマ色で整理し、本文の選択と検索一致を分離。表示文字のMarkdown装飾を保ち、隠れた記号・URLだけを必要に応じて表示する。
- コンパクトな構造空行へ通常caretを止めず、見えている編集位置へ移す。source、範囲選択、compositionを維持する。
- 表の左右移動と折り返し内の上下移動、同列セルへの移動に対応。表の下と右の帯全体から行・列を追加して直ちに入力できる。
- Ctrl+ClickはVS Codeの既定editorを尊重。別文書のLive Editorも準備完了後に見出しへ移動する。
- `editor.minimap.enabled` に従う表示専用ミニマップを追加。文書概要、表示範囲、検索・選択位置、クリックとドラッグのscrollに対応。
- Humanレビュー用候補。正式release、実OSのIME／操作感の受入は未実施。

## 0.2.0 UX interaction review — 2026-09-13

- 表を表示したままセルを編集。Tab／Shift+Tab、最終セルのTab行追加、右端／下側の＋から入力を継続できる。
- Ctrl+F／Hで右上に小さな検索・置換窓を開く。Markdown全文、case／word／regex／選択範囲、単一／全置換と既存Undo／Redoに対応。Escで本文入力へ戻る。
- 画像貼り付け後に本文入力行を確保し、非同期処理中に移ったUIからfocusを奪わない。許可root内画像の重複grantによるWebview再生成を抑止。
- 旧R2の独自UI採用判断待ちは解消。正式releaseとHuman IME／操作感の受入は未実施。

## 0.2.0 UX stability review — 2026-09-13

- 表の行・列追加直後に新しいセルへcaretとfocusを移し、パイプの直接編集は対象行のsource表示を維持。
- 画像のcontroller起動前要求を待機し、無関係な入力では読み込み済みDOMを再利用。実資源変更と旧sessionの寿命を分離。
- 常設の画像Markdown編集リンクを撤去。キーボード・画像クリック・context menuからのsource編集を維持。
- Live内の標準全文検索・置換は公開APIの判断待ち。既存Text Editor bridgeを暫定保持。

## 0.2.0 — UX修正版開発レビュー

- GFM表のセル編集、行列操作、配置変更、source表示切替。
- 相対画像の表示・編集と、画像のファイル選択・貼り付け・ドロップ挿入。
- 常設toolbarを撤去し、表・画像の標準context menuとkeyboard操作へ移行。
- 同じTextDocumentを標準Text Editorで検索・置換し、Live Editorへ戻る連携。正規表現・選択範囲はVS Code標準機能を使用。
- 標準Markdown linkのhover preview、Ctrl+クリック、見出しfragment。
- 保存済み単体文書の画像・リンク対応、未保存画像の標準Save As継続、read-only / Trust / URI別の制限。
- 通常通知は4秒で自動消去。データ保護警告は維持。
- ATX見出しの構造用区切りを入力時に生成・解除し、由来を追跡。通常本文・手動空行・入力行を保持し、構造余白だけコンパクト表示。
- 入力ACK中のStatus Bar hide/showを抑制。実視覚ちらつきの確認はレビュー待ち。

正式releaseではなく、実機のIME・操作感の確認前です。

All notable changes to this project will be documented in this file.

The project follows semantic versioning.

## [0.1.0] - 2026-09-08

### Added

- Stable Markdown Live Editor based on CodeMirror 6 with VS Code `TextDocument` authority.
- Source-preserving Save, Undo / Redo, external-update recovery, LF / CRLF, Tab / indentation, and Japanese IME handling.
- Conservative Live Preview for headings, emphasis, strikethrough, inline code, lists, task items, blockquotes, and simple links.
- Native Markdown Outline and bounded Custom CSS support.

### Known limitations

- Live Editor `Ctrl+F` search is deferred to v0.2+.
- Math, GFM table editing, image preview, Mermaid, and WikiLink / Backlink are outside the v0.1 scope.

## [Unreleased]

### Added

- Initial project scaffold and engineering specifications.
