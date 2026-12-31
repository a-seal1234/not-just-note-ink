import { TranslationDictionary } from '../types';

export const JA_WORKSPACE: TranslationDictionary = {
  // =========================================================================
  // Workspace Panel Titles & Short Titles (src/types/workspace.ts)
  // =========================================================================
  'Tool': 'ツール',
  'Sub Tool': 'サブツール',
  'Tool Property': 'ツールプロパティ',
  'Brush Size': 'ブラシサイズ',
  'Navigator': 'ナビゲーター',
  'References': 'リファレンス',
  '3D Studio': '3Dスタジオ',
  'Info': '情報',
  'Color Wheel': 'カラーサークル',
  'Color Sliders': 'カラースライダー',
  'Color Sets': 'カラーセット',
  'Color History': 'カラーヒストリー',
  'History': 'ヒストリー',
  'Quick Access': 'クイックアクセス',
  'Auto Action': 'オートアクション',

  // Narrow icon-strip / tab short labels
  'panelShort::Tool': 'ツール',
  'panelShort::Sub': 'サブ',
  'panelShort::Prop': 'プロパティ',
  'panelShort::Size': 'サイズ',
  'panelShort::Nav': 'ナビ',
  'panelShort::Refs': '参照',
  'panelShort::3D': '3D',
  'panelShort::Info': '情報',
  'panelShort::Color': 'カラー',
  'panelShort::Sliders': 'スライダー',
  'panelShort::Sets': 'セット',
  'panelShort::Recent': '履歴',
  'panelShort::Layer': 'レイヤー',
  'panelShort::Hist': '履歴',
  'panelShort::Quick': 'クイック',
  'panelShort::Actions': 'アクション',

  // =========================================================================
  // Workspace Presets & Command Catalog (src/types/workspace.ts, workspacePresets.ts)
  // =========================================================================
  'Default Illustration': 'イラスト（標準）',
  'Photoshop Studio': 'Photoshop 風',
  'Animate Studio': 'Animate 風',
  'Toonz Studio': 'Toonz 風',
  'Everything on the right like in Adobe Animate: tools at the edge, properties next to them':
    'Adobe Animate のように右側へ集約：端にツール、その隣にプロパティ',
  'Like OpenToonz: tools left, options on top, color and palette right':
    'OpenToonz 風：左にツール、上にオプション、右にカラーとパレット',
  'Clip Studio': 'CLIP STUDIO 風',
  'Manga Studio': '漫画制作',
  'Minimalist Tablet': 'ミニマル（液タブ向け）',
  'Balanced Atelier layout with brushes left & color/layers right':
    '左にブラシ、右にカラー・レイヤーを配置したバランスの良い標準レイアウト',
  'Slim left tool rail, right Color/Brushes/Layers stack & top Options Bar':
    '左にスリムなツールバー、右にカラー・ブラシ・レイヤー、上部にオプションバーを配置',
  'Classic CSP SubTool / Property / Color left + Navigator / Layers right':
    '左にサブツール・プロパティ・カラー、右にナビゲーター・レイヤーを配置した定番構成',
  'Inking-first panels with dedicated Quick Access & Brush Size stack':
    'クイックアクセスとブラシサイズを常設したペン入れ重視の漫画向けレイアウト',
  'Collapsed icon rails for maximum pen-display canvas space':
    'アイコンバー格納でキャンバス領域を最大化する液タブ向けレイアウト',

  // Command catalog labels & shortLabels
  'Flip Horizontal': '左右反転',
  'Flip H': '左右反転',
  'Flip Vertical': '上下反転',
  'Flip V': '上下反転',
  'Value Check (Live B/W)': '明度チェック（白黒表示）',
  'Value': '明度',
  'Clear Layer': 'レイヤーを消去',
  'Merge Down': '下のレイヤーと結合',
  'Merge': '結合',
  'New Layer': '新規レイヤー',
  'New Lyr': '新規',
  'Duplicate Layer': 'レイヤーを複製',
  'Dup Lyr': '複製',
  'Free Transform': '自由変形',
  'Transf': '変形',
  'Desel': '解除',
  'Reset Zoom': '表示倍率をリセット',
  'Fit': '全体',
  'Reset Zoom to 100%': '100%表示',
  '100%': '100%',
  'Reset Rotation': '回転をリセット',
  '0°': '0°',
  'Swap Colors': '描画色と背景色を入れ替え',
  'Swap': '入替',
  'Transparent Ink': '透明色',
  'Transp': '透明',
  'Pick': 'スポイト',
  'Lasso Selection': '投げなわ選択',
  'Toggle Fullscreen': 'フルスクリーン切替',
  'Full': '全画面',
  'Focus Mode (Hide Palettes)': 'フォーカスモード（パレット非表示）',
  'Focus': '集中',
  'Quick Brush Panel': 'クイックブラシパネル',
  'Ink Black': '墨黒',
  'Paper White': '紙白',
  'Favorites': 'お気に入り',

  // Workspace bundle validation (src/utils/workspacePresets.ts)
  'Workspace file is empty.': 'ワークスペースファイルが空です。',
  'Workspace file exceeds maximum allowed size (256 KB).':
    'ワークスペースファイルが最大サイズ（256 KB）を超えています。',
  'Workspace file is not valid JSON.': 'ワークスペースファイルの JSON 形式が正しくありません。',
  'Workspace file root must be a JSON object.':
    'ワークスペースファイルのルートは JSON オブジェクトである必要があります。',
  'Invalid workspace format identifier. Expected "{expected}".':
    'ワークスペースの形式識別子が無効です。「{expected}」が必要です。',
  'Unsupported workspace schema version: {version}. Expected version {expected}.':
    '未対応のワークスペーススキーマバージョンです: {version}（対応バージョン: {expected}）。',
  'Workspace file must include a non-empty "name" string.':
    'ワークスペースファイルには空でない「name」文字列が必要です。',
  'Workspace file contains no valid dock or floating panels.':
    'ワークスペースファイルに有効なドックまたはフローティングパネルが含まれていません。',
  'Bundled "appearance" field must be an object.':
    '同梱の「appearance」フィールドはオブジェクトである必要があります。',
  'Invalid bundled appearance: {error}': '同梱の外観設定が無効です: {error}',

  // =========================================================================
  // Dock Workspace & Floating Panel Window (DockWorkspace.tsx, FloatingPanelWindow.tsx)
  // =========================================================================
  'Panel': 'パネル',
  'Palette Dock Options': 'パレットドック設定',
  'Panel Options': 'パネル設定',
  '{title} — Drag tab to move, split side-by-side, or detach':
    '{title} — タブをドラッグして移動・左右分割・切り離し',
  '{title} — Drag tab to split or dock': '{title} — タブをドラッグして分割またはドッキング',
  '{title} (Click to pop out — position locked)': '{title}（クリックでポップアウト・位置ロック中）',
  '{title} (Click to pop out, drag to move or detach)':
    '{title}（クリックでポップアウト・ドラッグで移動または切り離し）',
  '{title} (Position locked)': '{title}（位置ロック中）',
  '{title} Floating Panel': '{title} フローティングパネル',
  'Expand {title}': '{title}を展開',
  'Hide {title}': '{title}を隠す',
  'Close {title}': '{title}を閉じる',
  'Detach {title}': '{title}を切り離す',
  'Detach Tool panel': 'ツールパネルを切り離す',
  'Detach & Float Palette': '切り離してフローティング表示',
  'Detach & Float Tool Panel': 'ツールパネルを切り離してフローティング表示',
  'Reattach {title} to dock': '{title}をドックに戻す',
  'Reattach to Dock': 'ドックに戻す',
  'Expand Panel': 'パネルを展開',
  'Collapse Panel': 'パネルを折りたたむ',
  'Hide / Collapse Panel': 'パネルを折りたたむ',
  'Close Palette': 'パレットを閉じる',
  'Close Panel': 'パネルを閉じる',
  'Dismiss Popover (Esc)': 'ポップオーバーを閉じる (Esc)',
  'Collapse Dock Strip': 'ドックストリップを格納',
  'Collapse Dock Column to Icon Strip': 'ドック列をアイコン表示に格納',
  'Expand Dock Column': 'ドック列を展開',
  'Expand & Pin Column': '列を展開して固定',
  'Collapse Bottom Dock': '下部ドックを折りたたむ',
  'Expand Bottom Dock': '下部ドックを展開',
  'Move to Left Dock': '左ドックへ移動',
  'Move to Right Dock': '右ドックへ移動',
  'Move to Bottom Dock': '下部ドックへ移動',
  'Move to New Column': '新しい列へ移動',
  'Dock to Left': '左ドックに格納',
  'Dock to Right': '右ドックに格納',
  'Dock to Bottom': '下部ドックに格納',
  'Dock to Strip': 'アイコンバーに格納',
  'Dock Left Edge': '左端にドッキング',
  'Dock Right Edge': '右端にドッキング',
  'New Left Column': '新しい左列を作成',
  'New Right Column': '新しい右列を作成',
  'Add as Tab': 'タブとして追加',
  'Group with {title}': '「{title}」とタブ統合',
  'Split Left': '左に分割',
  'Split Right': '右に分割',
  'Split Side-by-Side Left': '左側に並列分割',
  'Split Side-by-Side Right': '右側に並列分割',
  'Side-by-Side with Above': '上の段と並列配置',
  'Side-by-Side with Below': '下の段と並列配置',
  'Stack Above': '上に積む',
  'Stack Below': '下に積む',
  'Drop to create new Left Dock column': 'ドロップして左ドックに新しい列を作成',
  'Drop to create new Right Dock column': 'ドロップして右ドックに新しい列を作成',
  'Drop to dock beneath the canvas': 'ドロップしてキャンバス下部にドッキング',
  'Drag outside to float': '外側にドラッグしてフローティング化',
  'Release to float': '離してフローティング表示',
  'Drag to move or dock — Double-click to collapse/expand':
    'ドラッグで移動・ドッキング — ダブルクリックで折りたたみ / 展開',
  'Position locked': '位置ロック中',
  'Position locked — Double-click to collapse/expand':
    '位置ロック中 — ダブルクリックで折りたたみ / 展開',
  'Width locked': '幅ロック中',
  'Height locked': '高さロック中',
  'Size locked': 'サイズロック中',
  'Drag to resize': 'ドラッグしてサイズ変更',
  'Drag to resize width': 'ドラッグして幅を変更',
  'Drag to resize height': 'ドラッグして高さを変更',
  'Drag to resize dock column': 'ドラッグしてドック列の幅を変更',
  'Drag to resize Bottom Dock height': 'ドラッグして下部ドックの高さを変更',
  'Drag to resize side-by-side palettes': 'ドラッグして左右パレットの幅を変更',
  'Drag to resize stacked palettes': 'ドラッグして上下パレットの高さを変更',

  // =========================================================================
  // Welcome Screen & Community Links (WelcomeScreen.tsx, SocialIcons.tsx)
  // =========================================================================
  'Ink Studio · Free & Open Source': 'Ink Studio · 無料・オープンソース',
  'Studio Workspace': 'スタジオワークスペース',
  'Welcome back, {name}': 'おかえりなさい、{name}さん',
  'Good to see you, {name}': 'お会いできてうれしいです、{name}さん',
  'Hello again, {name}': 'またお会いしましたね、{name}さん',
  'Ready to draw, {name}?': '{name}さん、描く準備はできましたか？',
  "Let's make something, {name}": '{name}さん、何か作りましょう',
  'The canvas missed you, {name}': 'キャンバスが{name}さんを待っていました',
  'Welcome back': 'おかえりなさい',
  'Good to see you': 'お会いできてうれしいです',
  'Hello again': 'またお会いしましたね',
  'Ready to draw?': '描く準備はできましたか？',
  "Let's make something": '何か作りましょう',
  'The canvas missed you': 'キャンバスが待っていました',
  'Start a new canvas or open a file to begin drawing.': '新規キャンバスを作成するか、ファイルを開いて描き始めましょう。',
  'New Canvas': '新規キャンバス',
  'Open File': 'ファイルを開く',
  'Quick-Start Canvases': 'クイックスタートキャンバス',
  'Quick-Start Sheets': 'クイック作成テンプレート',
  '1-click canvas': 'ワンクリック作成',
  'Custom...': 'カスタム...',
  'Size, DPI & mode': 'サイズ・解像度・表現色',
  'Illustration 4K': 'イラスト 4K',
  'Manga B4': '漫画原稿 B4',
  'Webtoon': 'Webtoon',
  'Square Study': '正方形スタディ',
  'Pinned Projects': 'ピン留めした作品',
  'Recent Projects': '最近の作品',
  'Pinned': 'ピン留め中',
  'Pin {title}': '「{title}」をピン留め',
  'Unpin {title}': '「{title}」のピン留めを解除',
  'Pinned "{title}"': '「{title}」をピン留めしました',
  'Unpinned "{title}"': '「{title}」のピン留めを解除しました',
  'Remove {title}': '「{title}」を削除',
  'Removed "{title}"': '「{title}」をリストから削除しました',
  'Removed from list': 'リストから削除しました',
  'Deleted "{title}"': '「{title}」を削除しました',
  'Search projects...': '作品を検索...',
  'Search recent documents': '最近の作品を検索',
  'Clear search': '検索をクリア',
  'Clear Filter': 'フィルターをクリア',
  '{n} file': '{n}件のファイル',
  '{n} files': '{n}件のファイル',
  'Your drafting table is clear': '作業机はまだ真っ白です',
  'Pick a quick-start sheet above or open an existing .ink, .psd, or image file.':
    '上のクイック作成テンプレートを選ぶか、既存の .ink / .psd / 画像ファイルを開いてください。',
  'No projects matching "{query}"': '「{query}」に一致する作品が見つかりません',
  'Try a different filename or clear the search filter.':
    '別のファイル名で検索するか、検索フィルターをクリアしてください。',
  'Community and project links': 'コミュニティ・プロジェクトリンク',
  'Community and support links': 'コミュニティ・サポートリンク',
  'Issues': '不具合報告',
  'Discord': 'Discord',
  'Discord Community': 'Discord コミュニティ',
  'Join Ink Studio on Discord': 'Ink Studio の Discord に参加',
  'X (Twitter)': 'X (Twitter)',
  'Follow @inkstudio_app on X (Twitter)': 'X (Twitter) で @inkstudio_app をフォロー',
  'GitHub': 'GitHub',
  'GitHub Repository': 'GitHub リポジトリ',
  'Ink Studio on GitHub': 'GitHub で Ink Studio を見る',
  'Website': '公式サイト',
  'Ink Studio Website': 'Ink Studio 公式サイト',
  'Visit Ink Studio Website': 'Ink Studio 公式サイトを開く',
  'Report a bug or request a feature on GitHub': 'GitHub で不具合報告や機能リクエストを送る',

  // =========================================================================
  // New Canvas Modal (NewCanvasModal.tsx)
  // =========================================================================
  'Close new canvas dialog': '新規キャンバスダイアログを閉じる',
  'Close (Esc)': '閉じる (Esc)',
  'Document Name': 'ファイル名',
  'Dimensions': 'キャンバスサイズ',
  'Width ({unit})': '幅 ({unit})',
  'Height ({unit})': '高さ ({unit})',
  'Aspect ratio locked': '縦横比を固定中',
  'Lock aspect ratio': '縦横比を固定',
  'Portrait orientation': '縦向き（ポートレート）',
  'Landscape orientation': '横向き（ランドスケープ）',
  'Large canvas ({mp} MP) — may increase memory usage.':
    '大きなキャンバス（{mp} MP）です — メモリ使用量が増える場合があります。',
  'Resolution (DPI)': '解像度 (DPI)',
  'Custom DPI': 'カスタム DPI',
  'Screen': 'スクリーン',
  'Draft': '下書き',
  'Print': '印刷用',
  'Manga / Hi-Res': '漫画・高解像度',
  'Hi-Res': '高解像度',
  'Color Mode': '表現色',
  'Grayscale': 'グレースケール',
  'Monochrome': 'モノクロ',
  'MONO': 'モノクロ',
  'Screentone Frequency': '基本トーン線数',
  'Pick custom background color': 'カスタム背景色を選択',
  'Custom background color picker': 'カスタム背景色ピッカー',
  'Custom background hex color': 'カスタム背景色の16進カラーコード',
  'to create': 'で作成',
  'Create Canvas': 'キャンバスを作成',

  // New Canvas presets, tabs & swatches
  'Illustration': 'イラスト',
  'Manga': '漫画',
  'Illustration & Screen': 'イラスト・画面用',
  'Commercial Manga & Print': '商業漫画・印刷用',
  '--Shueisha--': '--集英社--',
  'Webtoon & Mobile': 'Webtoon・モバイル',
  'Full HD (1080p)': 'フルHD（1080p）',
  '4K Ultra HD': '4K Ultra HD',
  'A4 Print (300 DPI)': 'A4 印刷用（300 DPI）',
  'Square (1:1)': '正方形（1:1）',
  'Classic Photo (3:2)': 'クラシック写真（3:2）',
  'Ultrawide (21:9)': 'ウルトラワイド（21:9）',
  'Shueisha A (Shonen Jump)': '集英社 A判（少年ジャンプ）',
  'Shueisha B (Young Jump)': '集英社 B判（ヤングジャンプ）',
  'Manga B5 Commercial': '漫画 B5 商業誌用',
  'Manga B5 Draft': '漫画 B5 下書き・Web用',
  'Webtoon Episode': 'Webtoon エピソード',
  'Mobile Story (9:16)': 'モバイルストーリー（9:16）',
  'Custom Size': 'カスタムサイズ',
  'White': '白',
  'Warm': 'クリーム',
  'Dark': 'ダーク',
  'Black': '黒',

  // =========================================================================
  // Resize Canvas Modal & Overlay (ResizeCanvasModal.tsx, CanvasResizeOverlay.tsx)
  // =========================================================================
  'Resize Canvas': 'キャンバスサイズを変更',
  'Apply Crop & Resize': '切り抜き・サイズ変更を適用',
  'Apply Resize / Crop (Enter)': '切り抜き・サイズ変更を適用 (Enter)',
  'Drag to move panel · Double-click to reset position':
    'ドラッグでパネルを移動 · ダブルクリックで位置をリセット',
  'Collapse panel': 'パネルを折りたたむ',
  'Hide panel while cropping on canvas': 'キャンバス上で切り抜き中はパネルを隠す',
  'Canvas Bounds': 'キャンバス領域',
  'Scale Content': '画像解像度を変更',
  'Crop or expand directly on canvas without distorting pixels.':
    'ピクセルを変形せず、キャンバス上で直接切り抜き・拡張します。',
  'Resamples and scales all artwork to new dimensions.':
    'すべての描画内容を新しいサイズに合わせて拡大・縮小（リサンプリング）します。',
  'Current': '現在',
  'New Dimensions': '変更後サイズ',
  'Width (px)': '幅 (px)',
  'Height (px)': '高さ (px)',
  'Swap Width and Height': '幅と高さを入れ替え',
  'Swap Width and Height (Landscape ⇄ Portrait)': '幅と高さを入れ替え（横長 ⇄ 縦長）',
  'Keep Aspect Ratio': '縦横比を固定',
  'Ratio Free': '比率フリー',
  'Keep aspect ratio locked (Shift also locks while dragging)':
    '縦横比を固定します（ハンドル操作中は Shift でも固定可能）',
  'Aspect ratio free (hold Shift while dragging handles to lock)':
    '縦横比フリー（ハンドルをドラッグ中に Shift で固定）',
  'Free': 'フリー',
  'Crop Frame & Anchor': '切り抜き枠・基準点',
  'Custom Crop': 'カスタム切り抜き',
  'Drag handles on canvas to crop or expand. Drag inside to move, or drag outside to draw a new crop.':
    'キャンバス上のハンドルをドラッグして切り抜き・拡張できます。枠内ドラッグで移動、枠外ドラッグで新規作成します。',
  'Crop X (px)': '切り抜き X (px)',
  'Crop Y (px)': '切り抜き Y (px)',
  'Reset crop box to current canvas dimensions': '切り抜き枠を現在のキャンバスサイズに戻す',
  'Reset crop frame to original canvas': '切り抜き枠を元のキャンバスサイズに戻す',
  'Cycle crop composition guide grid': '切り抜き構図ガイドグリッドを切り替え',
  'Grid: {mode}': 'ガイド: {mode}',
  'Crop guide: {mode} (click to cycle)': '切り抜きガイド: {mode}（クリックで切り替え）',
  'Thirds': '三分割',
  'Golden': '黄金比',
  'Rule of Thirds': '三分割法',
  'Golden Ratio': '黄金比',
  'No Grid': 'ガイドなし',
  'Snap crop frame to active selection bounds': '選択範囲の境界に切り抜き枠を合わせる',
  'Manual DPI:': '手動 DPI:',
  'Ratio:': '比率:',
  'Top Center': '上中央',
  'Middle Left': '左中央',
  'Middle Right': '右中央',
  'Bottom Center': '下中央',
  'Drag to reposition canvas frame · Double-click to apply':
    'ドラッグでキャンバス枠を移動 · ダブルクリックで確定',
  'Resample': 'リサンプル',
  'Resize': 'サイズ変更',
  'Show Panel': 'パネルを表示',
  'Show Resize Canvas settings panel': 'キャンバスサイズ変更パネルを表示',
  'Hide Resize Canvas settings panel': 'キャンバスサイズ変更パネルを隠す',

  // =========================================================================
  // Delete / Close / Confirm / First-Time Modals
  // =========================================================================
  'Delete Document': 'ドキュメントを削除',
  'Select action': '操作を選択',
  'Remove from Recent List': '最近のリストから削除',
  'Removes entry from the studio. Keeps the file intact on disk.':
    'スタジオの一覧からのみ削除します。ディスク上のファイルはそのまま残ります。',
  'Permanently Delete from Disk': 'ディスクから完全に削除',
  'Erases file permanently from storage. Cannot be undone.':
    'ストレージからファイルを完全に消去します。この操作は元に戻せません。',
  'Cancel (Esc)': 'キャンセル (Esc)',
  'Confirm changes...': '変更の確認...',
  'Cancel close': '終了をキャンセル',
  'There are {count} canvases with unsaved changes.':
    '未保存の変更があるキャンバスが {count} 枚あります。',
  'Do you want to confirm these changes before closing?':
    '終了する前にこれらの変更を確認しますか？',
  '{name} has been changed. Do you want to save it?':
    '「{name}」は変更されています。保存しますか？',
  'Are you sure you want to close Ink Studio?': 'Ink Studio を終了してもよろしいですか？',
  "Don't show this message again": '次回からこのメッセージを表示しない',
  'Discard changes': '変更を破棄',
  'Do Not Save': '保存しない',
  'Artist Profile': 'アーティストプロフィール',
  'Display Name': '表示名',
  'Artist': 'アーティスト',
  'Configures session metadata. Editable anytime in Preferences.':
    'セッションのメタデータに使用されます。環境設定からいつでも変更できます。',

  // =========================================================================
  // Crash Recovery Modal (CrashRecoveryModal.tsx)
  // =========================================================================
  'Restore Unsaved Session': '未保存セッションの復元',
  'WAL Protected': 'WAL 保護済み',
  'Close recovery dialog': '復元ダイアログを閉じる',
  'Ink Studio detected an unexpected shutdown. Your progress can be restored from the recovery journal below.':
    'Ink Studio が予期せず終了したことを検出しました。以下のリカバリジャーナルから作業内容を復元できます。',
  'Sessions': 'セッション一覧',
  'Session {n}': 'セッション {n}',
  'Untitled Document': '名称未設定ドキュメント',
  'Document preview': 'ドキュメントプレビュー',
  'No Snapshot Preview': 'スナップショットのプレビューなし',
  'Canvas Size': 'キャンバスサイズ',
  'Resolution': '解像度',
  'Layer Tree': 'レイヤー構成',
  '{n} Layer': '{n} レイヤー',
  '{n} Layers': '{n} レイヤー',
  'Terminated At': '異常終了時刻',
  'Unknown': '不明',
  'Previous PID': '前回の PID',
  'WAL journal entries intact': 'WAL ジャーナルは正常に保持されています',
  'Discard All Sessions': 'すべてのセッションを破棄',
  'Discard All Sessions ({count})': 'すべてのセッションを破棄 ({count})',
  'Permanently discard all unsaved sessions': '未保存セッションをすべて完全に破棄',
  'Permanently discard all {count} unsaved sessions':
    '未保存セッション {count} 件をすべて完全に破棄',
  'Discarding All...': 'すべて破棄中...',
  'Discard & Start Fresh': '破棄して新規開始',
  'Discarding...': '破棄中...',
  'Restore Session': 'セッションを復元',
  'Restoring Canvas...': 'キャンバスを復元中...',
  'colorMode::color': 'カラー',
  'colorMode::grayscale': 'グレースケール',
  'colorMode::monochrome': 'モノクロ',

  // =========================================================================
  // About Modal, Update Modal, Update Toast, Changelog & Updater Service
  // =========================================================================
  'About Ink Studio': 'Ink Studio について',
  'Close about dialog': 'バージョン情報ダイアログを閉じる',
  "Drawing software that doesn't charge you rent.": '月額家賃を取らないお絵描きソフト。',
  "Built by Sora because paying a monthly subscription just to draw lines on a screen got old. It opens PSD and CSP files, loads .sut brushes, handles layers, manga tools, and multiplayer, and mostly behaves itself when you aren't looking.":
    '画面に線を引くだけで毎月サブスク代を払うのにうんざりした Sora が開発しました。PSD・CSP ファイルの読み込みや .sut ブラシ、レイヤー、漫画制作ツール、マルチプレイに対応しており、見ていないところでもだいたいお行儀よく動きます。',
  'No accounts, no telemetry, no forced AI slop, no cloud launcher eating your RAM. Hit Ctrl+S anyway. All software is held together by spite and duct tape.':
    'アカウント登録なし、テレメトリなし、押し付けがましいAI機能なし、メモリを食い潰すクラウドランチャーもなし。それでも Ctrl+S はこまめにどうぞ。世のソフトウェアはみな意地とガムテープでできています。',
  'Build': 'ビルド',
  'Desktop': 'デスクトップ',
  'Web': 'Web',
  'License': 'ライセンス',
  '3D Skeleton': '3D骨格モデル',
  'modified': '改変あり',
  'Stack': '技術構成',
  "What's New in v{version}": 'v{version} の新機能',
  'Updates': 'アップデート',
  'Check for Ink Studio updates': 'Ink Studio のアップデートを確認',
  'Report a Bug': '不具合を報告',
  'Copy version info': 'バージョン情報をコピー',
  'Copied': 'コピー済み',
  'Copied version info': 'バージョン情報をコピーしました',
  'Failed to copy version info': 'バージョン情報のコピーに失敗しました',
  '© 2026 Sora · Provided as-is, no warranty.': '© 2026 Sora · 現状有姿・無保証で提供されます。',

  // Changelog headings
  'changelog::New': '新機能',
  'changelog::Improvements': '改善',
  'changelog::Bug Fixes': '不具合修正',
  'changelog::Other': 'その他',
  'changelog::Added': '追加',
  'changelog::Changed': '変更',
  'changelog::Fixed': '修正',
  'changelog::Changes': '変更点',
  'changelog::Fixes': '修正',

  // Update Modal & Toast & Updater Service
  'Software Update': 'ソフトウェアアップデート',
  'Version Update': 'バージョンアップデート',
  'Close update modal': 'アップデートダイアログを閉じる',
  'Checking for updates...': 'アップデートを確認中...',
  'Current version: v{version}': '現在のバージョン: v{version}',
  'Ink Studio is up to date': 'Ink Studio は最新バージョンです',
  'v{version} is the latest available version.': 'v{version} が現在利用可能な最新バージョンです。',
  'Check Again': '再確認',
  'Release Notes': 'リリースノート',
  'Bug fixes and performance improvements.': '不具合の修正とパフォーマンスの改善を行いました。',
  'Skip This Version': 'このバージョンをスキップ',
  'Later': 'あとで',
  'Download & Install': 'ダウンロードしてインストール',
  'Confirm Restart Before Installing': 'インストール前の再起動確認',
  'Active Work Detected': '作業中のデータがあります',
  'You have unsaved changes and an active multiplayer session — save your work before installing, because Ink Studio will restart.':
    '未保存の変更と進行中のマルチプレイセッションがあります。インストール時に Ink Studio が再起動するため、事前に作業内容を保存してください。',
  'You have unsaved changes — save your work before installing, because Ink Studio will restart.':
    '未保存の変更があります。インストール時に Ink Studio が再起動するため、事前に作業内容を保存してください。',
  'You have an active multiplayer session — save your work before installing, because Ink Studio will restart.':
    'マルチプレイセッションが進行中です。インストール時に Ink Studio が再起動するため、事前に作業内容を保存してください。',
  'Save First': '先に保存する',
  'Install & Restart Anyway': 'このままインストールして再起動',
  'Downloading update...': 'アップデートをダウンロード中...',
  'Installing update & restarting...': 'アップデートをインストールして再起動中...',
  'Please keep Ink Studio open until the update completes.':
    'アップデートが完了するまで Ink Studio を閉じずにお待ちください。',
  'Update check failed': 'アップデートの確認に失敗しました',
  'Unable to reach the update server.': 'アップデートサーバーに接続できませんでした。',
  'Installed version: v{version}': 'インストール済みバージョン: v{version}',
  'Retry': '再試行',
  'Update Available': 'アップデート利用可能',
  'A new version of Ink Studio is ready to install':
    'Ink Studio の新しいバージョンをインストールできます',
  'View & Install': '詳細を見てインストール',
  'Dismiss update notification': 'アップデート通知を閉じる',
  'Dismiss notification': '通知を閉じる',
  'Update v{version} is available': 'アップデート v{version} が利用可能です',
  'Unable to check for updates': 'アップデートを確認できませんでした',
  'Update check failed: {message}': 'アップデートの確認に失敗しました: {message}',
  'No pending update found. Please check for updates again.':
    '適用可能なアップデートが見つかりません。もう一度確認してください。',
  'Update installed — please restart Ink Studio to apply it':
    'アップデートをインストールしました — 適用するには Ink Studio を再起動してください',
  'Failed to download and install update': 'アップデートのダウンロード・インストールに失敗しました',
  'Update failed: {message}': 'アップデートに失敗しました: {message}',

  // =========================================================================
  // Focus Mode HUDs (src/components/focus/*)
  // =========================================================================
  'Focus Mode HUD Settings': 'フォーカスモード HUD 設定',
  'Focus Mode HUD Options': 'フォーカスモード HUD オプション',
  'Focus Mode HUDs': 'フォーカスモード HUD',
  'Customize Focus Mode HUDs': 'フォーカスモード HUD をカスタマイズ',
  'Close Focus HUD Options': 'フォーカス HUD 設定を閉じる',
  'Atelier HUD': 'アトリエ HUD',
  'Pure Canvas': 'ピュアキャンバス',
  'Tool Rail': 'ツールレール',
  'Brush Sliders HUD': 'ブラシスライダー HUD',
  'Quick Action Dock': 'クイックアクションドック',
  'Floating Color Wheel': 'フローティングカラーサークル',
  'Hide Top Header Bar': '上部ヘッダーバーを隠す',
  'Auto-Fade While Drawing': '描画中に自動で薄く表示',
  'Reset HUD Positions': 'HUD の位置をリセット',
  'Focus HUD positions reset': 'フォーカス HUD の位置をリセットしました',
  'Exit Focus': 'フォーカス終了',
  'Exit Focus Mode (Tab)': 'フォーカスモードを終了 (Tab)',

  // Focus Tool Rail
  'Focus Tool Rail': 'フォーカスツールレール',
  'Drag to move Tool Rail · Double-click to snap back':
    'ドラッグでツールレールを移動 · ダブルクリックで元の位置に戻す',
  'Brush (B)': 'ブラシ (B)',
  'Eraser (E)': '消しゴム (E)',
  'Eyedropper (I)': 'スポイト (I)',
  'Fill (G)': '塗りつぶし (G)',
  'Gradient (Shift+G)': 'グラデーション (Shift+G)',
  'Marquee (M)': '長方形選択 (M)',
  'Lasso (L)': '投げなわ選択 (L)',
  'Bézier Pen (P)': 'ベクターペン (P)',
  'Shapes (U)': '図形 (U)',
  'Liquify (J)': 'ゆがみ (J)',
  'Retouch (S)': 'レタッチ (S)',
  'Transform (Ctrl+T)': '自由変形 (Ctrl+T)',
  'Primary: {color}': '描画色: {color}',
  'Primary color swatch': '描画色スウォッチ',
  'Secondary: {color} (X to swap)': '背景色: {color}（X キーで入れ替え）',
  'Swap colors': '描画色と背景色を入れ替え',

  // Focus Brush Sliders HUD
  'Focus Brush Controls': 'フォーカスブラシコントロール',
  'Drag to move Brush Controls · Double-click to snap back':
    'ドラッグでブラシコントロールを移動 · ダブルクリックで元の位置に戻す',
  'Expand Brush Controls': 'ブラシコントロールを展開',
  'Collapse Brush Controls': 'ブラシコントロールを折りたたむ',
  'Brush Opacity': 'ブラシ不透明度',
  'Brush Flow': 'インク量',
  'Flow / Ink': 'インク量',
  'Tool Strength': 'ツールの強さ',
  'Undo (Ctrl+Z)': '元に戻す (Ctrl+Z)',
  'Redo (Ctrl+Y)': 'やり直す (Ctrl+Y)',
  'Brush Tool': 'ブラシツール',
  'Eraser Tool': '消しゴムツール',

  // Focus Quick Action Dock
  'Focus Quick Actions': 'フォーカスクイックアクション',
  'Drag to move Quick Action Dock · Double-click to recenter':
    'ドラッグでクイックアクションドックを移動 · ダブルクリックで中央に戻す',
  'Customize Quick Action Dock': 'クイックアクションドックをカスタマイズ',
  'Customize Focus Quick Actions': 'フォーカスクイックアクションをカスタマイズ',
  'Customize Quick Actions': 'クイックアクションをカスタマイズ',
  'Reset to default focus actions': '初期のフォーカスアクションに戻す',
  'Close customize popover': 'カスタマイズポップオーバーを閉じる',
  'Active ({count})': '表示中 ({count})',
  'Move left': '左へ移動',
  'Move right': '右へ移動',
  'Right Side Buttons': '右側のボタン',
  'Available Commands': '追加可能なコマンド',

  // Focus Floating Color Card
  'Focus Color Wheel': 'フォーカスカラーサークル',
  'Drag to move Color Wheel · Double-click to snap back':
    'ドラッグでカラーサークルを移動 · ダブルクリックで元の位置に戻す',
  'Expand Color Wheel': 'カラーサークルを展開',
  'Collapse Color Wheel': 'カラーサークルを折りたたむ',
  'Hide Floating Color Wheel': 'フローティングカラーサークルを隠す',
  'Hide Color Wheel in Focus Mode': 'フォーカスモード中のカラーサークルを非表示にする',
  'Primary Color: {color}': '描画色: {color}',
  'Select Primary Color': '描画色を選択',
  'Secondary Color: {color}': '背景色: {color}',
  'Select Secondary Color': '背景色を選択',
  'Swap Primary & Secondary Colors (X)': '描画色と背景色を入れ替え (X)',
  'Pick recent color {color}': '最近使った色 {color} を選択',

  // =========================================================================
  // Canvas Viewport HUD (CanvasViewportHud.tsx)
  // =========================================================================
  'Size {size}px': 'サイズ {size}px',
  'Hard {value}%': '硬さ {value}%',
  'Quick Palette': 'クイックパレット',
  'Drop 3D model (.glb, .gltf, .obj) to load':
    '3Dモデル（.glb / .gltf / .obj）をドロップして読み込み',
  'Drop image to import as layer': '画像をドロップしてレイヤーとして読み込み',
  'Drop 3D model (.glb, .gltf, .obj) or image':
    '3Dモデル（.glb / .gltf / .obj）または画像をドロップ',

  // =========================================================================
  // Document Lifecycle, App Close, File Dialogs, Save Manager & External Drop
  // =========================================================================
  'Failed to close window': 'ウィンドウを閉じられませんでした',
  'File': 'ファイル',
  'Save dialog is not available in this environment':
    'この環境では保存ダイアログを使用できません',
  'Save dialog was not available': '保存ダイアログを開けませんでした',
  'Export Image As': '画像を別名で書き出し',
  'Ink Studio & Image Files': 'Ink Studio・画像ファイル',
  'Ink Studio Project': 'Ink Studio プロジェクト',
  'Ink Studio Project (*.ink)': 'Ink Studio プロジェクト (*.ink)',
  'Photoshop Document with Layers': 'Photoshop ドキュメント（レイヤー付き）',
  'Photoshop Document with Layers (*.psd)': 'Photoshop ドキュメント（レイヤー付き）(*.psd)',
  'PNG Image': 'PNG 画像',
  'PNG Image (*.png)': 'PNG 画像 (*.png)',
  'JPEG Image': 'JPEG 画像',
  'JPEG Image (*.jpg, *.jpeg)': 'JPEG 画像 (*.jpg, *.jpeg)',
  'WebP Image': 'WebP 画像',
  'WebP Image (*.webp)': 'WebP 画像 (*.webp)',
  'Encoding {format}...': '{format} 形式でエンコード中...',
  'Export complete': '書き出しが完了しました',
  'Legacy .sora format is read-only. Save as .ink instead.':
    '旧 .sora 形式は読み取り専用です。代わりに .ink 形式で保存してください。',
  'No valid file handle or disk path to save to': '保存先のファイルパスが見つかりません',
  'Write permission denied for file handle': 'ファイルへの書き込み権限がありません',

  // .ink Serialization & Parsing (inkSerialize.ts, inkParse.ts)
  'Preparing project metadata...': 'プロジェクトのメタデータを準備中...',
  'Generating preview thumbnail...': 'プレビューサムネイルを生成中...',
  'Saving tiles ({done}/{total})...': 'タイルを保存中 ({done}/{total})...',
  'Saving layer masks ({done}/{total})...': 'レイヤーマスクを保存中 ({done}/{total})...',
  'Saving time-lapse frames ({done}/{total})...':
    'タイムラプスフレームを保存中 ({done}/{total})...',
  'Finalizing .ink archive...': '.ink アーカイブを作成中...',
  'Saved successfully': '保存が完了しました',
  'Invalid .ink project: expected binary ZIP container':
    '無効な .ink プロジェクトです: ZIP コンテナ形式ではありません',
  'Unpacking {label} container...': '{label} コンテナを展開中...',
  'Unsafe archive path in {label} file: "{name}"':
    '{label} ファイル内に安全でないアーカイブパスが含まれています: 「{name}」',
  'Invalid {label} project: missing manifest.json':
    '無効な {label} プロジェクトです: manifest.json が見つかりません',
  'Invalid {label} project: manifest.json exceeds size limit':
    '無効な {label} プロジェクトです: manifest.json がサイズ上限を超えています',
  'Invalid {label} dimensions: {width}x{height}':
    '{label} のキャンバスサイズが無効です: {width}×{height}',
  'Invalid {label} manifest: missing layers array':
    '無効な {label} マニフェストです: layers 配列が見つかりません',
  'Invalid {label} project: tile count {count} exceeds limit':
    '無効な {label} プロジェクトです: タイル数 {count} が上限を超えています',
  'Invalid tile coordinates in {label} archive: {path}':
    '{label} アーカイブ内のタイル座標が無効です: {path}',
  'Loading tiles ({done}/{total})...': 'タイルを読み込み中 ({done}/{total})...',
  'Invalid {label} project: time-lapse frame count {count} exceeds limit':
    '無効な {label} プロジェクトです: タイムラプスフレーム数 {count} が上限を超えています',
  'Unsafe time-lapse frame path in {label} archive: "{path}"':
    '{label} アーカイブ内に安全でないタイムラプスパスが含まれています: 「{path}」',
  'Invalid {label} project: time-lapse frame "{path}" exceeds 8 MB size limit':
    '無効な {label} プロジェクトです: タイムラプスフレーム「{path}」が 8 MB の上限を超えています',
  'Loading time-lapse frames ({done}/{total})...':
    'タイムラプスフレームを読み込み中 ({done}/{total})...',
  'Project loaded': 'プロジェクトを読み込みました',

  // Document Lifecycle Manager toasts, progress & dialogs
  'layer': 'レイヤー',
  'Kept collaborators\' changes on {count} overlapping tile(s)': '重なった {count} 個のタイルで他の参加者の変更を保持しました',
  'Viewers have read-only access': '閲覧者は読み取り専用です',
  'Cannot delete the only raster layer': '最後のラスターレイヤーは削除できません',
  'Deleted layer "{name}"': 'レイヤー「{name}」を削除しました',
  'Copied layer "{name}"': 'レイヤー「{name}」をコピーしました',
  'Clipboard is empty': 'クリップボードが空です',
  'Pasted into "{name}"': '「{name}」に貼り付けました',
  'Paste "{name}"': '「{name}」を貼り付け',
  'Pasted "{name}" from file': 'ファイルから「{name}」を貼り付けました',
  'Paste Image Failed': '画像の貼り付けに失敗しました',
  'Failed to paste image from file: {error}': 'ファイルからの画像貼り付けに失敗しました: {error}',
  'Switched to {name}': '「{name}」に切り替えました',
  'Created {name}': '「{name}」を作成しました',
  'Crop / Resize Canvas ({width} × {height})': 'キャンバス切り抜き・サイズ変更 ({width} × {height})',
  'Resize Canvas ({width} × {height})': 'キャンバスサイズ変更 ({width} × {height})',
  'Canvas resized to {width} × {height} px': 'キャンバスサイズを {width} × {height} px に変更しました',
  'Saved to {name}': '「{name}」に保存しました',
  'Saved as {name}': '「{name}」として保存しました',
  'Save Failed': '保存に失敗しました',
  'Failed to save file.': 'ファイルの保存に失敗しました。',
  'Exported image to {name}': '「{name}」に画像を書き出しました',
  'Export Failed': '書き出しに失敗しました',
  'Failed to export image.': '画像の書き出しに失敗しました。',
  'Loading {name}...': '「{name}」を読み込み中...',
  'Importing Brush: {name}...': 'ブラシ「{name}」を読み込み中...',
  'Imported brush "{name}"': 'ブラシ「{name}」を読み込みました',
  'Failed to import brush file.': 'ブラシファイルの読み込みに失敗しました。',
  'Importing Color Set: {name}...': 'カラーセット「{name}」を読み込み中...',
  'Imported color set "{name}" ({count} colors)':
    'カラーセット「{name}」（{count}色）を読み込みました',
  'Failed to import color set file.': 'カラーセットファイルの読み込みに失敗しました。',
  'Importing 3D model "{name}" into 3D stage...':
    '3Dモデル「{name}」を3Dステージへ読み込み中...',
  'Migrating time-lapse to local storage ({count} frame)...':
    'タイムラプスをローカルストレージへ移行中 ({count} フレーム)...',
  'Migrating time-lapse to local storage ({count} frames)...':
    'タイムラプスをローカルストレージへ移行中 ({count} フレーム)...',
  'Migrating time-lapse to local storage ({done}/{total})...':
    'タイムラプスをローカルストレージへ移行中 ({done}/{total})...',
  'Opened {name}': '「{name}」を開きました',
  'Opened {name} — time-lapse resumed': '「{name}」を開きました — タイムラプス録画を再開',
  'Opened {name} — time-lapse resumed ({count} frames)':
    '「{name}」を開きました — タイムラプス録画を再開（{count} フレーム）',
  'Migrated legacy {name} (read-only) — save as .ink':
    '旧形式「{name}」を読み込みました（読み取り専用）— .ink で保存してください',
  'Imported "{name}" (Notice: {notice})': '「{name}」を読み込みました（注意: {notice}）',
  'Imported "{name}" with {count} CSP import notices — check inspector':
    '「{name}」を読み込みました（CSP読み込み注意: {count}件 — インスペクターで確認）',
  'Could Not Open File': 'ファイルを開けませんでした',
  'Could not open "{name}".': '「{name}」を開けませんでした。',
  'Unsupported or corrupted file.': '未対応の形式、またはファイルが破損しています。',
  'File could not be read.': 'ファイルを読み込めませんでした。',
  'Permission denied to open "{title}"': '「{title}」を開く権限がありません',
  'Cannot reopen "{title}" directly — select the file to open':
    '「{title}」を直接開き直せません — 開くファイルを選択してください',
  'Session restored from crash': 'クラッシュ前のセッションを復元しました',
  'Restored "{name}" ({strokes} strokes, {mutations} mutations recovered)':
    '「{name}」を復元しました（{strokes} ストローク・{mutations} 操作を復旧）',
  'Recovery Failed': '復元に失敗しました',
  'Failed to restore crashed session.': 'クラッシュ前のセッションの復元に失敗しました。',
  'Crashed session discarded': 'クラッシュ前のセッションを破棄しました',
  'Discarded all {count} crashed sessions': 'クラッシュ前のセッション {count} 件をすべて破棄しました',
  'Discarded {discarded} of {total} crashed sessions':
    'クラッシュ前のセッション {total} 件中 {discarded} 件を破棄しました',
  'Page reload blocked to protect unsaved artwork':
    '未保存の作品を保護するため、ページの再読み込みをブロックしました',
  'Page reload is disabled in Ink Studio': 'Ink Studio ではページの再読み込みが無効になっています',

  // External File Drop (useExternalFileDrop.ts)
  ', ': '、',
  '{count} skipped': '{count}件スキップ',
  'max {max} per drop': '1回のドロップ上限 {max}件',
  'Imported {count} image as layer': '{count}枚の画像をレイヤーとして読み込みました',
  'Imported {count} image as layer ({notes})':
    '{count}枚の画像をレイヤーとして読み込みました（{notes}）',
  'Imported {count} images as layers': '{count}枚の画像をレイヤーとして読み込みました',
  'Imported {count} images as layers ({notes})':
    '{count}枚の画像をレイヤーとして読み込みました（{notes}）',
  'Imported "{name}" as layer': '「{name}」をレイヤーとして読み込みました',
  '3D model exceeds 250 MB limit.': '3Dモデルが 250 MB の上限を超えています。',
  'Image exceeds 100 MB limit.': '画像が 100 MB の上限を超えています。',
  'Failed to read dropped 3D model file.': 'ドロップされた3Dモデルファイルを読み込めませんでした。',
  'Failed to import dropped 3D model.': 'ドロップされた3Dモデルの読み込みに失敗しました。',
  'Failed to read dropped image file.': 'ドロップされた画像ファイルを読み込めませんでした。',
  'Failed to import dropped image.': 'ドロップされた画像の読み込みに失敗しました。',
  'Unsupported file type. Drop .glb, .gltf, .obj 3D models or PNG, JPG, WebP, GIF, BMP, SVG images.':
    '未対応のファイル形式です。.glb / .gltf / .obj の3Dモデル、または PNG / JPG / WebP / GIF / BMP / SVG 画像をドロップしてください。',
  'Unsupported file type. Drop a .glb, .gltf, or .obj 3D model.':
    '未対応のファイル形式です。.glb / .gltf / .obj の3Dモデルをドロップしてください。',
  'Unsupported file type. Drop PNG, JPG, WebP, GIF, BMP, or SVG images.':
    '未対応のファイル形式です。PNG / JPG / WebP / GIF / BMP / SVG 画像をドロップしてください。',

  // Contextual homonym disambiguations
  'dpiPreset::Screen': '画面用',
  'aspectRatio::Free': 'フリー',
  // Dock panel shortcuts & Focus Mode floating windows
  'Show in Focus Mode': 'フォーカスモードでも表示',
  'Keep this window on screen while Focus Mode hides the other palettes': 'フォーカスモードで他のパレットを隠しても、このウィンドウは表示したままにします',
  'Assign Shortcut...': 'ショートカットを割り当て...',
  'Panel Shortcut': 'パレットのショートカット',
  'Show/Hide Panel': 'パレットの表示/非表示',
  '{panel} panel hidden': '{panel}パレットを非表示にしました',
  '{panel} panel shown': '{panel}パレットを表示しました',
  'Panels': 'パレット',
  'Hide the panel, or bring it back where it was': 'パレットを隠す、または元の位置に戻します',
  'Show/Hide Tool Panel': 'ツールパレットの表示/非表示',
  'Show/Hide Sub Tool Panel': 'サブツールパレットの表示/非表示',
  'Show/Hide Tool Property Panel': 'ツールプロパティパレットの表示/非表示',
  'Show/Hide Brush Size Panel': 'ブラシサイズパレットの表示/非表示',
  'Show/Hide Navigator Panel': 'ナビゲーターパレットの表示/非表示',
  'Show/Hide References Panel': 'リファレンスパレットの表示/非表示',
  'Show/Hide 3D Studio Panel': '3Dスタジオパレットの表示/非表示',
  'Show/Hide Info Panel': '情報パレットの表示/非表示',
  'Show/Hide Color Wheel Panel': 'カラーサークルパレットの表示/非表示',
  'Show/Hide Color Sliders Panel': 'カラースライダーパレットの表示/非表示',
  'Show/Hide Color Sets Panel': 'カラーセットパレットの表示/非表示',
  'Show/Hide Color History Panel': 'カラーヒストリーパレットの表示/非表示',
  'Show/Hide Layer Panel': 'レイヤーパレットの表示/非表示',
  'Show/Hide History Panel': 'ヒストリーパレットの表示/非表示',
  'Show/Hide Quick Access Panel': 'クイックアクセスパレットの表示/非表示',
  'Show/Hide Auto Action Panel': 'オートアクションパレットの表示/非表示',
  // --- TASK-210: web OPFS catalog / lock-conflict / save-deferred / quota / backup ---
  'Saved Documents': '保存済みドキュメント',
  'Import Backup': 'バックアップをインポート',
  'Storage is {pct}% full — consider exporting a backup.':
    'ストレージが{pct}%使用されています — バックアップのエクスポートを検討してください。',
  'No saved documents yet — create or open one and it will be kept here.':
    '保存済みドキュメントはまだありません — 作成または開くと、ここに保存されます。',
  'Rename document': 'ドキュメントの名前を変更',
  'Renamed "{title}"': '"{title}" の名前を変更しました',
  'Rename failed — the document may be open in another tab':
    '名前変更に失敗しました — ドキュメントが別のタブで開かれているかもしれません',
  'Delete "{title}"? This cannot be undone.': '"{title}" を削除しますか？ この操作は取り消せません。',
  'Exported backup "{title}"': 'バックアップをエクスポートしました "{title}"',
  'Backup export failed': 'バックアップのエクスポートに失敗しました',
  'Imported backup "{title}"': 'バックアップをインポートしました "{title}"',
  'Backup import failed — the file may be corrupt':
    'バックアップのインポートに失敗しました — ファイルが破損しているかもしれません',
  'Opening saved documents is not available here': 'ここでは保存済みドキュメントを開けませんでした',
  'This document is open in another tab — changes saved locally when possible':
    'このドキュメントは別のタブで開かれています — 変更は可能なかぎりローカルに保存されます',
  'This document is open in another tab — rename not saved':
    'このドキュメントは別のタブで開かれています — 名前変更は保存されませんでした',
  'Save deferred — the raster could not be serialized. Your changes are kept in the recovery log; please retry.':
    '保存を延期しました — ラスターをシリアル化できませんでした。変更は復旧ログに保持されています。再試行してください。',
  'This saved document has no raster snapshot to open':
    'この保存済みドキュメントには開くラスターのスナップショットがありません',
  // 'Rename' + 'Delete' live in common.ts (名前を変更 / 削除) — not redefined
  // here to avoid cross-domain value conflicts.
  'Backup': 'バックアップ',
  'Menus': 'メニュー',
  'Cmds': 'コマンド',
  'Command': 'コマンド',
  'No shortcuts. Click Edit to add menus, panels, tools, commands, brushes, or colors.': 'ショートカットがありません。「編集」をクリックして、メニュー、パレット、ツール、コマンド、ブラシ、色を追加してください。',
  'Search menus, panels, tools...': 'メニュー、パレット、ツールを検索...',
  'Clear Search': '検索をクリア',
  'No matching items': '一致する項目はありません',
  'No menu commands available': '利用できるメニューコマンドはありません',
  'Retouch / Blend': '修正・混色',
  'Pen / Vector': 'ペン・ベクター',
  'Symm': '対称',
  'View Mirror is active — click to reset view flip': '表示の反転が有効です。クリックで反転を解除',
  'Flip H+V': '左右・上下反転',
  'Live Value Check (B/W) is active — click or press Shift+Y to return to Color': '明度チェック（白黒表示）が有効です。クリックまたは Shift+Y でカラー表示に戻ります',
  'Toggle Symmetry Ruler': '対称定規のオン/オフ',
  'Symmetry Ruler: ON ({mode}) — Click to disable': '対称定規: オン（{mode}）。クリックで無効化',
  'Quadrant': '4分割',
  'Kaleidoscope': '万華鏡',
  'Size on Screen': '画面サイズ',
  'Scale brush size with zoom so it appears constant on screen': 'ズームに連動してブラシサイズを調整し、画面上で一定の大きさを保ちます',
};
