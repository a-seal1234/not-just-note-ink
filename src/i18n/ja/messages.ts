import { TranslationDictionary } from '../types';

/** Text that reaches the UI indirectly: history labels, messages from peers, default names. */
export const JA_MESSAGES: TranslationDictionary = {
  // Transform bar
  'Transform Active': '変形中',
  'Apply or cancel transform to use other tools': '他のツールを使うには、変形を確定またはキャンセルしてください',

  // macOS application menu
  'Services': 'サービス',
  'Hide Ink Studio': 'Ink Studioを隠す',
  'Hide Others': 'ほかを隠す',
  'Show All': 'すべてを表示',
  'Quit Ink Studio': 'Ink Studioを終了',
  'Toggle Full Screen': 'フルスクリーン切り替え',

  // macOS shortcut settings
  'Recording shortcut — press any key combo with Cmd, Shift, or Alt (Esc to cancel)':
    'ショートカットを記録中 — Cmd・Shift・Altを組み合わせたキーを押してください（Escでキャンセル）',
  'Click any key badge to rebind. Supports Cmd, Shift, and Alt — including direct shortcuts for custom sub tools & groups.':
    'キーバッジをクリックして割り当てを変更できます。Cmd・Shift・Altに対応し、カスタムサブツールやグループにも直接割り当てられます。',
  '⌘ Cmd, ⌥ Option = Alt · Click any key to inspect or rebind': '⌘ Cmd、⌥ Option = Alt · キーをクリックして確認・変更',

  // Canvas navigation toasts
  'View Fit ({percent})': '全体表示（{percent}）',

  // History labels (undo / redo toasts)
  'Add Perspective Ruler': 'パース定規を追加',
  'Remove Perspective Ruler': 'パース定規を削除',
  'Edit Perspective Ruler': 'パース定規を編集',
  'Enable Straight Ruler': '直線定規を有効化',
  'Disable Straight Ruler': '直線定規を無効化',
  'Remove Straight Ruler': '直線定規を削除',
  'Edit Straight Ruler': '直線定規を編集',
  'Edit Layer': 'レイヤーを編集',
  'Update Layers': 'レイヤーを更新',
  'Draw Shape': '図形を描画',
  'Vector Stroke': 'ベクター線',
  'Pen Path': 'ペンのパス',
  'Initial State': '最初の状態',
  'Open Document': 'ドキュメントを開く',
  'Remote Mask': '共同制作者のマスク',

  // Command names and brush descriptions
  'Clear Selection / Layer': '選択範囲・レイヤーを消去',
  'Clear active selection or clear active layer content': '選択範囲内、または編集中のレイヤーの内容を消去',
  'Custom brush': 'カスタムブラシ',
  'Clip Studio Paint Textured Brush': 'Clip Studio Paint テクスチャブラシ',
  'Clip Studio Paint Brush': 'Clip Studio Paint ブラシ',
  'Symmetry: {mode}': '対称: {mode}',
  'symmetryShort::V': '縦',
  'symmetryShort::H': '横',
  'symmetryShort::4×': '4×',
  'symmetryShort::Rad': '放射',
  'symmetryShort::Kal': '万華',

  // Clip Studio Paint brush import notices
  'Unsupported CSP non-brush sub-tool detected ({category}): imported with fallback brush parameters.':
    'ブラシ以外のサブツールです（{category}）。代わりのブラシ設定で読み込みました。',
  'Missing external paper texture material ({materials}): not embedded in MaterialFile; paper grain disabled.':
    '用紙テクスチャ素材（{materials}）がファイルに含まれていないため、紙質を無効にしました。',
  'Missing external brush tip material ({materials}): not embedded in MaterialFile; using procedural tip fallback.':
    'ブラシ先端素材（{materials}）がファイルに含まれていないため、代わりの先端形状を使用します。',
  'Missing external dual brush tip material ({materials}): not embedded in MaterialFile; using procedural fallback.':
    'デュアルブラシの先端素材（{materials}）がファイルに含まれていないため、代わりの形状を使用します。',

  // Storage
  'Storage quota exceeded: could not save {item}. Free up browser storage space.':
    '保存領域の上限を超えたため、{item}を保存できませんでした。空き容量を増やしてください。',
  'Browser storage quota exceeded. Some local data could not be saved.': '保存領域の上限を超えたため、一部のデータを保存できませんでした。',
  'active decoration preset': '選択中のデコレーションプリセット',
  'artist name flag': 'アーティスト名の設定',
  'custom sub tool groups': 'カスタムサブツールグループ',
  'palm rejection mode': 'パームリジェクションの設定',
  'saved looks': '保存した外観',
  'sphere floating position': 'カラースフィアの位置',
  'text settings': 'テキスト設定',
  'user brush tips': 'ユーザーブラシ先端',

  // File dialog filters
  'Photoshop Document': 'Photoshop ドキュメント',
  'Brushes & Color Sets': 'ブラシ・カラーセット',
  'Images': '画像',

  // Default names
  'Workspace {n}': 'ワークスペース {n}',
  'Auto Action {n}': 'オートアクション {n}',
  'Default Actions': '標準アクション',
  'Scene {n}': 'シーン {n}',
  'Lighting Setup {n}': 'ライティング設定 {n}',

  // 3D light names
  'Light {n}': 'ライト {n}',
  'Spot {n}': 'スポット {n}',
  'Point {n}': '点光源 {n}',
  'studio3dLight::Key': 'キー',
  'studio3dLight::Fill': 'フィル',
  'studio3dLight::Rim': 'リム',
  'studio3dLight::Spot': 'スポット',
  'studio3dLight::Cool Fill': '寒色フィル',
  'studio3dLight::Warm Rim': '暖色リム',
  'studio3dLight::Warm Key': '暖色キー',
  'studio3dLight::Cool Sky': '寒色の空',
  'studio3dLight::Ice Rim': 'アイスリム',
  'studio3dLight::Magenta Key': 'マゼンタキー',
  'studio3dLight::Cyan Rim': 'シアンリム',
  'studio3dLight::Violet Fill': 'バイオレットフィル',
  'studio3dLight::Golden Sun': '金色の太陽',
  'studio3dLight::Dusk Sky': '夕暮れの空',
  'studio3dLight::Ember Rim': '残り火リム',
  'studio3dLight::Crimson Key': 'クリムゾンキー',
  'studio3dLight::Scarlet Rim': 'スカーレットリム',
  'studio3dLight::Soft Key': 'ソフトキー',
  'studio3dLight::Wrap Fill': 'ラップフィル',
  'studio3dLight::Halo Rim': 'ハローリム',

  // Collaboration: permission and connection messages
  'Layer is locked by {name}': 'このレイヤーは{name}によってロックされています',
  'Only {name} or the Host can unlock this layer': 'このレイヤーのロックを解除できるのは{name}とホストのみです',
  'Only {name} or the Host can lock this layer': 'このレイヤーをロックできるのは{name}とホストのみです',
  'Cannot delete "{layer}" — locked by {name}': '「{layer}」は{name}がロックしているため削除できません',
  'Cannot delete "{layer}" — owned by {name}': '「{layer}」は{name}のレイヤーのため削除できません',
  'Only the lock owner or the Host can unlock this layer': 'このレイヤーのロックを解除できるのは、ロックした人とホストのみです',
  'Only the layer owner or the Host can lock this layer': 'このレイヤーをロックできるのは、オーナーとホストのみです',
  'Cannot delete "{layer}" — locked by another user': '「{layer}」は他のユーザーがロックしているため削除できません',
  'Cannot delete "{layer}" — owned by another user': '「{layer}」は他のユーザーのレイヤーのため削除できません',
  'Cannot lock layer under another peer ID': '他のユーザーの名義でレイヤーをロックすることはできません',
  'Cannot reassign layer ownership': 'レイヤーのオーナーは変更できません',
  "Cannot modify ownership of another user's layer": '他のユーザーのレイヤーのオーナーは変更できません',
  'Only the layer owner or Host can lock this layer': 'このレイヤーをロックできるのはオーナーとホストのみです',
  'Only the layer owner or Host can delete this layer': 'このレイヤーを削除できるのはオーナーとホストのみです',
  'Cannot delete a layer locked by another user': '他のユーザーがロックしたレイヤーは削除できません',
  'Cannot delete a locked layer': 'ロックされたレイヤーは削除できません',
  "Cannot delete another user's layer": '他のユーザーのレイヤーは削除できません',
  'Cannot delete another user layer': '他のユーザーのレイヤーは削除できません',
  "Cannot unlock another user's layer": '他のユーザーのレイヤーのロックは解除できません',
  'Cannot unlock another user layer': '他のユーザーのレイヤーのロックは解除できません',
  'Only the Host can moderate participants': '参加者を管理できるのはホストのみです',
  'You were kicked by the host': 'ホストによって退出させられました',
  'You have been banned from this room': 'このルームからBANされています',
  'Must join room before sending chat messages': 'チャットを送信するには、先にルームに参加してください',
  'Must join room before sending actions': '操作を送信するには、先にルームに参加してください',
  'Must join room before drawing': '描画するには、先にルームに参加してください',
  'Action not permitted': 'この操作は許可されていません',
  'Too many connection attempts': '接続の試行回数が多すぎます',
  'Room is full': 'ルームが満員です',
  'Room is full (maximum {count} guests)': 'ルームが満員です（ゲストは最大{count}人）',
  'Host closed the room': 'ホストがルームを閉じました',
  'Host closed the P2P room': 'ホストがP2Pルームを閉じました',
  'Host disconnected from the P2P room': 'ホストがP2Pルームから切断しました',
  'Host closed the connection before handshake completed': '接続が完了する前にホストが切断しました',
  'Connection timed out ({url})': '接続がタイムアウトしました（{url}）',
  'Failed to connect to socket server ({url})': 'サーバーに接続できませんでした（{url}）',
  'Failed to bind to port {port}: {reason}': 'ポート {port} を使用できません：{reason}',
  'Worldwide tunnel failed: {reason}': 'グローバルトンネルを開始できませんでした：{reason}',
  'Could not reach the room host. Verify the Room Code/Secret and ensure the host tablet is online.':
    'ルームのホストに接続できませんでした。ルームコードとシークレットを確認し、ホストがオンラインであることを確かめてください。',
  'The room host could not prove that it knows the Room Secret.': 'ホストがルームシークレットを正しく確認できませんでした。',

  // Color set import errors
  'Clip Studio color set file is empty.': 'CLIP STUDIOのカラーセットファイルが空です。',
  'Clip Studio color set file exceeds 8 MB limit.': 'CLIP STUDIOのカラーセットファイルが上限の8 MBを超えています。',
  'Invalid Clip Studio color set (.cls): missing SLCC header.':
    'CLIP STUDIOのカラーセット（.cls）として読み込めません: SLCCヘッダーがありません。',
  'Clip Studio color set (.cls) is truncated.': 'カラーセット（.cls）のデータが途中で切れています。',
  'Clip Studio color set (.cls) header is truncated.': 'カラーセット（.cls）のヘッダーが途中で切れています。',
  'Clip Studio color set contains no color swatches.': 'カラーセットに色が含まれていません。',
  'Clip Studio color set (.cls) color table is truncated.': 'カラーセット（.cls）の色データが途中で切れています。',
  'Clip Studio color set (.cls) has an invalid swatch entry.': 'カラーセット（.cls）に不正な色データがあります。',
  'No opaque colors found in Clip Studio color set.': 'カラーセットに不透明な色が見つかりません。',
  'Invalid PNG file: missing PNG signature.': 'PNGファイルとして読み込めません: PNGの識別データがありません。',
  'PNG file is truncated.': 'PNGファイルが途中で切れています。',
  'Invalid PNG IHDR chunk.': 'PNGのヘッダー（IHDR）が不正です。',
  'PNG image has zero dimensions.': 'PNG画像のサイズが0です。',
  'PNG image dimensions exceed safety limit.': 'PNG画像のサイズが上限を超えています。',
  'Unsupported PNG encoding parameters.': '対応していないPNG形式です。',
  'Unsupported PNG filter type: {value}': '対応していないPNGフィルター形式です: {value}',
  'Unsupported PNG color type: {value}': '対応していないPNGカラー形式です: {value}',
  'Unsupported PNG bit depth: {value}': '対応していないPNGのビット深度です: {value}',
  'Invalid PNG file: missing IHDR chunk.': 'PNGファイルとして読み込めません: IHDRがありません。',
  'Invalid PNG file: missing IDAT image data.': 'PNGファイルとして読み込めません: 画像データがありません。',
  'Indexed PNG is missing PLTE palette chunk.': 'インデックスカラーPNGにパレットがありません。',
  'Failed to decompress PNG image data.': 'PNG画像データを展開できませんでした。',
  'PNG scanline data is truncated.': 'PNG画像データが途中で切れています。',
  'Interlaced PNG scanline data is truncated.': 'インターレースPNGの画像データが途中で切れています。',
  'PNG palette file is empty.': 'PNGパレットファイルが空です。',
  'PNG palette file exceeds 25 MB limit.': 'PNGパレットファイルが上限の25 MBを超えています。',
  'Invalid PNG palette file: missing PNG signature.': 'PNGパレットとして読み込めません: PNGの識別データがありません。',
  'No opaque colors found in PNG palette image.': 'PNGパレットに不透明な色が見つかりません。',
  'Unsupported color set format "{format}".': '対応していないカラーセット形式です（「{format}」）。',
  'Maximum of {count} color sets reached. Delete a set before importing.':
    'カラーセットは最大{count}個です。読み込む前に不要なセットを削除してください。',
};
