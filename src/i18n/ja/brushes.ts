import { TranslationDictionary } from '../types';

export const JA_BRUSHES: TranslationDictionary = {
  // ===========================================================================
  // 1. Contextual Disambiguation Keys
  // ===========================================================================
  'pressure::linear': 'リニア',
  'pressure::soft': '柔らかめ',
  'pressure::hard': '硬め',
  'pressure::G-Pen': 'Gペン',
  'pressure::Firm': 'やや硬め',

  'pressureShort::Lin': '直線',
  'pressureShort::G': 'G',
  'pressureShort::Soft': '弱',
  'pressureShort::Firm': '硬',
  'pressureShort::Hard': '強',

  'renderMode::stamp': 'スタンプ',
  'renderMode::bristle-ribbon': '剛毛リボン',
  'renderMode::bristle-hybrid': '剛毛ハイブリッド',

  'bristleProfile::round': '丸筆',
  'bristleProfile::flat': '平筆',
  'bristleProfile::filbert': 'フィルバート',
  'bristleProfile::fan': '扇筆',
  'bristleProfile::rake': 'レーキ',
  'bristleProfile::knife': 'ナイフ',
  'bristleProfile::custom': 'カスタム',

  'angleDynamics::Stroke': '線の向き',
  'flip::Alt': '交互',
  'flip::Rand': 'ランダム',
  'grainMap::Flow': 'ストローク追従',
  'textureMode::Compare': '濃度比較',
  'textureMode::Height': '高さ',
  'textureMode::Height (Linear)': '高さ（リニア）',
  'textureMode::Outline': '輪郭',
  'dualBlend::Lin Burn': 'リニア焼込',
  'dualBlend::Col Burn': '焼込カラー',

  'mixingMode::Blend': '混色',
  'mixingMode::Running': '色延び',
  'mixingMode::Smear': 'にじみ',
  'mixingMode::Impasto': '厚塗り',

  'brushCategory::pen': 'ペン',
  'brushCategory::sketch': '鉛筆・スケッチ',
  'brushCategory::brush': '筆・ブラシ',
  'brushCategory::blend': '色混ぜ・ぼかし',
  'brushCategory::natural-paint': '厚塗り・リアル画材',
  'brushCategory::texture-fx': '質感・エフェクト',
  'brushCategory::deco-background': '背景',
  'brushCategory::deco-clothing': '衣装・レース',
  'brushCategory::deco-effect': '効果',
  'brushCategory::custom': '読み込み・カスタム',
  'brushCategory::eraser': '消しゴム',

  'blendMode::Behind': '背景',
  'blendMode::Clear': '消去',
  'blendMode::Compare Density': '濃度比較',

  'fill::Scale': '拡縮',
  'gradientType::linear': '直線',
  'gradientType::radial': '円形',
  'gradientType::mesh': 'メッシュ',

  'shapeDrawMode::stroke': '線',
  'shapeDrawMode::fill': '塗り',
  'shapeDrawMode::both': '線と塗り',
  'shapeDrawMode::Stroke': '線',

  'penMode::draw': '描画',
  'penMode::edit': '制御点編集',

  'lineCap::Round': '丸型',
  'lineCap::Flat': 'フラット',
  'lineCap::Square': '突出',

  'lineJoin::Sharp': 'マイター（鋭角）',
  'lineJoin::Round': 'ラウンド（丸）',
  'lineJoin::Bevel': 'ベベル（面取り）',

  'tool::brush': 'ブラシ',
  'tool::eraser': '消しゴム',
  'tool::decoration': 'デコレーション',
  'tool::eyedropper': 'スポイト',
  'tool::pipette': 'スポイト',
  'tool::hand': '手のひら',
  'tool::zoom': 'ズーム',
  'tool::rotate': '回転',
  'tool::move': 'レイヤー移動',
  'tool::fill': '塗りつぶし',
  'tool::gradient': 'グラデーション',
  'tool::retouch': 'レタッチ',
  'tool::pen': 'ベクターペン',
  'tool::shape': '図形',
  'tool::liquify': 'ゆがみ',
  'tool::select-rect': '長方形選択',
  'tool::select-lasso': '投げなわ選択',
  'tool::select-wand': '自動選択',
  'tool::select-pen': '選択ペン',
  'tool::select-eraser': '選択範囲消し',
  'tool::text': 'テキスト',
  'tool::transform': '変形',
  'tool::object': 'オブジェクト',
  'tool::frame': 'コマ枠',
  'tool::3d': '3D',
  'tool::ruler': '定規',
  'tool::perspective-ruler': 'パース定規',
  'tool::symmetry': '対称定規',
  'tool::crop': '切り抜き',

  // ===========================================================================
  // 2. Built-in Brush Sections, Categories, Badges & Group Tag Swatches
  // ===========================================================================
  Pen: 'ペン',
  Sketch: '鉛筆・スケッチ',
  Brush: 'ブラシ',
  Blend: '色混ぜ',
  'Natural Paint': '厚塗り・リアル画材',
  Natural: 'リアル画材',
  Paint: '厚塗り',
  'Texture & FX': '質感・エフェクト',
  FX: '効果',
  Background: '背景',
  Clothing: '衣装・レース',
  Effect: '効果',
  Imported: '読み込み',
  'Imported / Custom': '読み込み・カスタム',
  Favorites: 'お気に入り',
  Eraser: '消しゴム',

  // Badges
  'brushBadge::Sketch': 'スケッチ',
  Oil: '油彩',
  Dry: 'ドライ',
  Acrylic: 'アクリル',
  Knife: 'ナイフ',
  Matte: 'マット',
  Water: '水彩',
  Pastel: 'パステル',
  Ribbon: 'リボン',
  Fan: '扇筆',
  Ink: 'インク',
  Foliage: '植物',
  Portrait: '人物',
  Texture: 'テクスチャ',
  Sky: 'スカイブルー',
  Glow: '発光',
  Lineart: '線画',
  Blender: 'Blender',
  Everyday: '定番',
  Charcoal: '木炭',
  Chalk: 'チョーク',
  Splash: 'スプラッシュ',
  Glaze: 'グレーズ',
  Detail: '細部',
  'Dry Blend': 'ドライ混色',
  Concept: 'コンセプト',
  Atmosphere: '空気感',
  Patina: 'マチエール',
  Impasto: '厚塗り',

  // Group Tag Swatches & Quick Colors
  Default: '標準',
  Indigo: 'インディゴ',
  Emerald: 'エメラルド',
  Amber: 'アンバー',
  Rose: 'ローズ',
  Violet: 'バイオレット',
  White: '白',
  Black: '黒',
  'Soft White': 'オフホワイト',
  Red: '赤',

  // ===========================================================================
  // 3. Built-in Preset Brushes (presetBrushes.ts — 34 Presets)
  // ===========================================================================
  'G-Pen': 'Gペン',
  'Classic CSP G-Pen — Razor-Sharp Pressure Taper & Pen Tilt Swell':
    '王道のGペン。筆圧によるシャープな入り抜きとペンの傾きによる強弱を再現します。',

  'Real G-Pen': 'リアルGペン',
  'Authentic CSP Dip-Pen Nib — Jagged Porous Mask, Concave J-Curve & Pressure Nib Spread':
    'つけペン風のリアルGペン。わずかなにじみとエッジのざらつき、筆圧によるペン先の開きを再現します。',

  'Textured Pen': 'ざらつきペン',
  'Authentic CSP Textured Pen — Random-Rotated Elliptical Nib with Compare-Density Edge Tooth':
    '楕円先端のランダム回転と濃度比較による紙の引っかかりを持つ、味わい深いざらつきペンです。',

  'Rough Pen': '荒ペン',
  'CSP Ribbon Rough Ink Pen — Organic Tiling Ink Strand with Pressure, Tilt & Velocity Dynamics':
    '有機的なリボン質感を備えた荒ペン。筆圧・傾き・速度に応じて表情豊かなインク線を描けます。',

  'Dot Pen': 'ドットペン',
  '1-Bit Pixel Crisp Binary Pen (Zero Anti-Aliasing)':
    'アンチエイリアスなしのくっきりとした1ピクセル二値ペンです。',

  Calligraphy: 'カリグラフィ',
  'Broad-Edge Angled Chisel Nib with Thick/Thin Directional Contrast':
    '斜めカットの平ペン先。ストローク方向に応じた美しい太細のコントラストを生み出します。',

  'Mechanical Pencil': 'シャープペンシル',
  'Firm 0.5mm Lead — Thin, Tilt-Independent, Crisp Edge & Minimal Grain':
    '0.5mm芯のような硬めの描き味。傾きの影響を抑えたシャープな輪郭と繊細な粒状感です。',

  'HB / 2B Pencil': 'HB / 2B 鉛筆',
  'Classic Graphite — Moderate Tooth, Smooth Pressure Flow & Gentle Tilt Shading':
    '標準的な黒鉛鉛筆。程よい紙の凹凸感となめらかな筆圧変化、自然な傾きシェーディングに対応します。',

  '6B / 8B Pencil': '6B / 8B 鉛筆',
  'Rich Soft Graphite — Strong Paper Tooth, Heavy-Pressure Clog & Broad Tilt Edge':
    '濃く柔らかい黒鉛鉛筆。強い紙目と筆圧による塗り込み、寝かせ描きによる広い陰影表現に最適です。',

  'Charcoal Pencil': '木炭鉛筆',
  'Deep Matte Dry Carbon — Jagged Edge, Aggressive Tooth, Edge Crumbs & Tilt Shading':
    '深くマットなドライカーボン質感。荒いエッジと強い紙目、粉の飛び散りや傾き塗りに対応します。',

  'Standard Chalk': 'チョーク',
  'Powdery Dry Chalk Stick — Heavy Mineral Tooth & Tilt Shading':
    '粉っぽいドライチョーク。粗めの紙質感とペンの傾きによる面塗りに適しています。',

  'Alla-Prima Oil Flat': 'アラプリマ平筆（油彩）',
  'Asymmetric Flat Hog-Bristle — Crisp Architectural Edge & Feathered Tail for Lost-and-Found Planes':
    '非対称の豚毛平筆。シャープなエッジと柔らかな抜けを両立し、メリハリのある面塗りに最適です。',

  'Loaded Impasto Oil': '厚塗り油彩',
  'Chiseled Multi-Tuft Hog-Bristle Filbert — Bold Impasto Ridges & Rich Directional Color Drag':
    'たっぷり絵具を含ませた剛毛フィルバート。力強い盛り上がり（マチエール）と豊かな色引きを再現します。',

  'Dry Bristle Rake': 'ドライ剛毛レーキ',
  'Separated Organic Bristle Clusters — Expressive Dry Highlights, Cheek Scratches, Hair & Fabric Tooth':
    '毛先が割れたドライ剛毛ブラシ。ハイライトのかすれ、髪の流れ、布地の質感表現に活躍します。',

  'Concept Matte Chalk / Gouache': 'コンセプトマットチョーク／ガッシュ',
  'Sculptural Chipped Square Chalk + Mineral Dual Brush — Crisp Concept-Art Planes & Velvety Matte Tooth':
    '欠けた角型チョークと質感デュアルブラシの組み合わせ。コンセプトアートの立体面とマットな肌理に最適です。',

  'Silky Portrait Round': 'シルキーポートレート丸筆',
  'Creamy Organic Portrait Round — Luminous Skin Glazing, Rose Petals & Velvety Pigment Blend':
    'なめらかな人物画向け丸筆。透明感のある肌のグレーズや柔らかな顔料混色に適しています。',

  'Canvas Scumble / Old Master': 'キャンバス・スカンブル（古典油彩）',
  'Multi-Tip Dry-Oil Scumble — Broken-Color Tweed, Umber Grounds & Linen Peak Patina':
    '複数先端によるドライ油彩の擦り塗り。麻布の凹凸に色を乗せる古典技法を再現します。',

  'Soft Glaze Airbrush': 'ソフトグレーズエアブラシ',
  'Silky Zero-Banding Airbrush — Atmospheric Halation, Soft Shadow Glazes & Luminous Glow':
    '滑らかな階調のエアブラシ。空気感の演出、柔らかい影のグレーズ、自然な発光表現に最適です。',

  'Atmospheric Grain Shader': '粒子グレインシェーダー',
  'Organic Mineral-Cloud Stipple — Dusty Skies, Painterly Film Grain & Textured Mist':
    '有機的な点描粒状ブラシ。霞んだ空や絵画的なフィルム粒子、表情のある霧の描写に向いています。',

  'Detail & Specular Liner': 'ディテール＆ハイライト細筆',
  'Springy Tapered Sable Detail Filbert — Crisp Gold Filigree, Eyelashes & Glowing Specular Glints':
    'コシのあるセーブル細筆。金属装飾、まつ毛、瞳のキャッチライトなど精密な描き込みに最適です。',

  'Velvet Skin Blend': 'ベルベット肌なじませ',
  'Silky Optical Skin Blender — Soft CSP Blur Diffusion & Kubelka-Munk Tonal Harmony':
    '滑らかな肌用ブレンダー。柔らかな光学ぼかしと自然な顔料調色により、濁りの少ない階調を作ります。',

  'Oil Bristle Smudge': '油彩剛毛スマッジ',
  'Directional Flat Bristle Smudger — Pulls & Blends Wet Oil While Keeping Brushwork Alive':
    '筆跡を生かしたまま濡れた油絵具を伸ばして混ぜる、方向性のある平筆スマッジです。',

  'Matte Chalk Blender': 'マットチョークブレンダー',
  'Velvety Concept-Art Chalk Blender — Melts Hard Planes into Soft Matte Gradients with Tooth Intact':
    '紙目を残しながら面の境界を滑らかなマット階調へ溶け込ませるチョーク系ブレンダーです。',

  'Rake Hair & Fur Smear': 'レーキ髪・毛並み延ばし',
  'Fine Multi-Strand Rake Blender — Pulls Wispy Hair, Mane, Fur & Feather Threads Across Edges':
    '細かな多毛レーキ型ブレンダー。髪の毛先や動物の毛並み、羽根の繊維を自然に引き延ばします。',

  'Canvas Scumble Melter': 'キャンバス質感なじませ',
  'Porous Dry-Bristle Scumble Blender — Dissolves Hard Edges Directly into Authentic Canvas Grain':
    '多孔質のドライ剛毛で、硬い境界をキャンバス地に溶け込ませるようになじませます。',

  'Wet Finger Tip': '濡れ指先',
  'CSP Finger Tip Smudger — Firm Directional Paint Pulling for Flowing Hair, Mist & Long Trails':
    'しっかりと絵具を引き延ばす指先ツール。流れる髪や霧、長い色引きの表現に適しています。',

  'Impasto Bristle Oil': '厚塗り剛毛油彩',
  'Thick Tactile Oil Paint with Pronounced 3D Bristle Ridges, Specular Sheen & Linen Weave Fringes':
    '立体的な筆跡の凹凸と油彩特有の光沢、麻布のカスレを備えた本格厚塗り油彩ブラシです。',

  'Creamy Oil Filbert': 'クリーミー油彩フィルバート',
  'Buttery Oil Filbert with Per-Bristle Spatial Color Pickup & Vibrant Multi-Color Curved Streaks':
    '毛束ごとの色拾いに対応した滑らかなフィルバート筆。鮮やかな多色混色ストロークを描けます。',

  'Stiff Separated Bristles with Crisp Parallel Tracks, Paint Exhaustion & Linen Weave Breakup':
    '硬く分かれた毛先が描くシャープな平行スジと、絵具切れ・麻布のかすれを再現します。',

  'Heavy Body Acrylic': 'ヘビーボディアクリル',
  'Opaque Springy Flat Bristle Acrylic with Crisp Edges, Satin Relief & Controlled Wet Blending':
    '不透明でコシのあるアクリル平筆。シャープなエッジ、サテン調の凹凸、コントロールしやすい混色を備えます。',

  'Palette Knife': 'ペインティングナイフ',
  'Sharp-Edged Painting Knife with Heavy Border Paint Ridges & Bold Spatial Scraping':
    '鋭いエッジと縁の厚塗り盛り上がり、大胆な削り・引き延ばしを再現するペインティングナイフです。',

  'Velvet Gouache': 'ベルベットガッシュ',
  'Smooth Matte Opaque Gouache with Gentle Wet Reactivation & Fine Gesso Tooth':
    '不透明でマットなベルベット調ガッシュ。柔らかな再溶解と繊細なジェッソ地の質感を備えます。',

  'Granulating Watercolor': '分離水彩',
  'Translucent Watercolor Glaze with Wet Edge Rim & Pigment Settling into Cold-Press Valleys':
    '水彩境界と紙の凹みへの顔料沈殿（グラニュレーション）を再現する透明水彩ブラシです。',

  'Dry Bristle Blender': 'ドライ剛毛ブレンダー',
  'Zero-Load Physical Fan Bristle Blender — Pulls & Harmonizes Paint with Relief Grooves Intact':
    '絵具量ゼロの物理扇筆ブレンダー。厚塗りの筆跡溝を残したまま絵具を引き延ばして調和させます。',

  'Soft Oil Pastel': 'ソフトオイルパステル',
  'Creamy Oil Pastel with Broad Stylus Tilt Shading & Crisp Coverage Across Rough Paper Peaks':
    'クリーミーなオイルパステル。傾きによる広い面塗りと粗い紙の凹凸への鮮やかな乗りが特徴です。',

  // ===========================================================================
  // 3a. Everyday Brushes & Erasers (11 Presets)
  // ===========================================================================
  'Maru Pen': '丸ペン',
  'Extra-Fine Round Nib — Hairline Strokes for Hair, Eyelashes & Hatching':
    '極細の丸ペン。髪の毛、まつ毛、カケアミなどの繊細な線に向いています。',

  'Monoline Fineliner': '均一線ミリペン',
  'Constant-Width Technical Liner — Panel Frames, Backgrounds & Mechanical Drawing':
    '太さが変わらない製図用ペン。コマ枠、背景、メカの作画に向いています。',

  'Fude Brush Pen': '筆ペン',
  'Flexible Japanese Brush Pen — Dramatic Thick-to-Thin Lines With a Dry, Streaky Tail':
    'しなやかな筆ペン。大きな太細の強弱と、かすれた払いを表現できます。',

  'Soft Airbrush': 'ソフトエアブラシ',
  'Smooth Airbrush — Gradual Buildup for Shadows, Glow & Gradients':
    'なめらかなエアブラシ。影、発光、グラデーションを少しずつ重ねられます。',

  'Hard Round': 'ハード円ブラシ',
  'Crisp Round Brush — Pressure Controls Size':
    '輪郭のはっきりした丸ブラシ。筆圧で太さが変わります。',

  'Soft Round': 'ソフト円ブラシ',
  'Soft-Edged Round Brush — Pressure Controls Opacity':
    '輪郭の柔らかい丸ブラシ。筆圧で不透明度が変わります。',

  'Flat Color / Cel Shading': 'ベタ塗り・アニメ塗り',
  'Even, Fully Opaque Color — Base Fills & Crisp Anime Shadows':
    'ムラのない完全不透明の塗り。下塗りやくっきりしたアニメ影に向いています。',

  'Simple Blender': 'シンプルブレンダー',
  'Clean Round Blender — Smooths Colors Together With No Texture & No Added Paint':
    'クセのない丸いぼかしブラシ。質感も絵の具も加えずに色をなじませます。',

  'Hard Eraser': 'ハード消しゴム',
  'Crisp-Edged Eraser — Clean, Complete Removal':
    '輪郭のはっきりした消しゴム。きれいに完全に消せます。',

  'Soft Eraser': 'ソフト消しゴム',
  'Feathered Eraser — Fades Edges & Shading, Pressure Controls Strength':
    '輪郭の柔らかい消しゴム。端や陰影をぼかすように消し、筆圧で強さが変わります。',

  'Kneaded Eraser': '練り消しゴム',
  'Putty Eraser — Lifts Pencil Little by Little, Lighter With Every Pass':
    '練り消し。なぞるたびに鉛筆の線を少しずつ薄くします。',

  // ===========================================================================
  // 3b. Pro & Blender Expanded Built-in Preset Brushes (28 New Presets)
  // ===========================================================================
  'Clean Lineart Inker': 'クリーン線画ペン',
  'Ultra-Predictable Pointed Kolinsky Drop — Silky Tapered Manga & Anime Lineart':
    '素直な描き味のコリンスキー水滴ペン先。滑らかな入り抜きで漫画・アニメの線画に最適です。',

  'Rough Ink Pen': 'ラフインクペン',
  'Expressive Hand-Cut Rough Nib — Dynamic Ink-Bleed Tooth for Comics & Concept Lines':
    '手削りの荒いペン先。にじみと引っかかりのある表情豊かなコミック・コンセプト線画を描けます。',

  'Chisel Marker': 'チゼルマーカー',
  'Beveled Felt Chisel Marker — Layered Translucent Multiply Glaze for Copic-Style Shading':
    '斜めカットのフェルト平芯マーカー。乗算の重ね塗りでコピック風の透明感ある着彩ができます。',

  'Bold Concept Marker': '太字コンセプトマーカー',
  'Wide Opaque Chisel Marker — Bold Graphic Silhouette & Thumbnail Blocking':
    '幅広の不透明チゼルマーカー。力強いシルエット描きやサムネイルの面構成に最適です。',

  'Silky Sketcher': 'シルキースケッチ鉛筆',
  'Forgiving Everyday Graphite Pencil — Smooth Pressure Response & Warm Cotton Tooth':
    '扱いやすい定番グラファイト鉛筆。素直な筆圧応答と心地よいコットン紙の肌理を備えます。',

  'Textured Graphite Pencil': '質感グラファイト鉛筆',
  'Classic 2B/4B Wooden Pencil — Responsive Pen-Tilt Broad Shading Over Crisp Tooth':
    '定番の2B/4B木製鉛筆。ペンの傾きに応じた広い陰影塗りとシャープな紙目を再現します。',

  'Soft 6B Shading Pencil': '柔らか6B陰影鉛筆',
  'Rich Velvety 6B Graphite Lead — Expressive Life Drawing, Hatching & Deep Tonal Shadows':
    '濃く滑らかな6B軟質黒鉛。クロッキー、ハッチング、深みのある陰影表現に最適です。',

  'Academic Charcoal Stick': 'デッサン木炭スティック',
  'Broad Snapped Charcoal Bar — Sweeping Side-of-Stick Figure Shading Over Rough Paper Tooth':
    '幅広の折れ木炭スティック。側面を使った大胆な人物デッサンの面塗りと荒目紙のかすれを再現します。',

  'Compressed Charcoal': 'コンプレスド木炭',
  'Crisp Compressed Charcoal Point — Razor Anatomy Construction Lines & Deep Core Shadows':
    '硬質な圧縮木炭ポイント。鋭いアタリ線・構造線から漆黒のコアシャドウまで自在に描けます。',

  'White Chalk Scumble': 'ホワイトチョーク擦り',
  'Worn Beveled Conte & Chalk Wedge — Luminous Opaque Highlights Across Toned Paper Grain':
    '角の削れたコンテ・チョーク片。トーン紙の凹凸に不透明なハイライトを擦り乗せる表現に最適です。',

  'Planar Clay Strip': '面取りクレイストリップ',
  'Chamfered Sculptural Clay Strip — Architectural Planes, Portrait Blocking & Clean Form Facets':
    '面取りされた彫刻風クレイストリップ。立体面のブロックインやシャープな形態把握に最適です。',

  'Lost & Found Edge': 'ロスト＆ファウンドエッジ',
  'Half-Hard / Half-Soft Crescent Wedge — Carve Razor Silhouettes & Soft Form Shadows in One Stroke':
    '片側が硬く片側が柔らかい三日月ウェッジ筆。鋭い輪郭と柔らかな影を1ストロークで描き分けられます。',

  'Soft Sculpt Paint': 'ソフトスカルプトペイント',
  'Buttery Soft Velvet Shader — Effortless Forgiving Tonal Modeling with Zero Digital Banding':
    'バターのように滑らかなベルベット調ペイント。バンディングのない自然な立体モデリングができます。',

  'Comfy Flat Gouache': 'コンフィ平ガッシュ',
  'Creamy Opaque Matte Gouache — Dual-Brush Mineral Tooth for Vibrant Everyday Illustration':
    'クリーミーで不透明なマットガッシュ。デュアルブラシの粒子感で鮮やかな普段使いイラストに最適です。',

  'Alla Prima Portrait Flat': 'アラプリマ人物平筆',
  'Expressive Hog-Bristle Portrait Flat — Crisp Leading Edge, Feathered Tail & Pigment Mixing':
    '表情豊かな豚毛ポートレート平筆。鋭い先端エッジ、柔らかい抜け、自然な顔料混色を両立します。',

  'Classical Oil Filbert': '古典油彩フィルバート',
  'Loaded Multi-Tuft Hog Filbert — Lush Parallel Oil Ridges & Creamy Running-Color Blending':
    '絵具をたっぷり含んだ豚毛フィルバート。豊かな平行筆跡と滑らかな色延び混色を実現します。',

  'Splash Speed Rake': 'スプラッシュ剛毛レーキ',
  'Multi-Tine Organic Bristle Rake — Dramatic Hair Streaks, Hatching & Sweeping Motion Energy':
    '複数の毛束に分かれた剛毛レーキ筆。髪の流れやハッチング、勢いのある動きを力強く描けます。',

  'Old Master Sfumato Glaze': '古典スフマートグレーズ',
  'Whisper-Soft Velvety Airbrush Glaze — Luminous Atmospheric Rim Glow & Banding-Free Shadows':
    '繊細なベルベット調グレーズエアブラシ。光の滲みや空気感、階調飛びのない柔らかい影に最適です。',

  'Kolinsky Detail Sable': 'コリンスキー細密セーブル',
  'Needle-Pointed Kolinsky Sable — Precision Highlights, Eyelashes, Filigree & Final Polish':
    '針先のように鋭いコリンスキーセーブル細筆。瞳のハイライト、まつ毛、装飾細部の仕上げに最適です。',

  'Painterly Oil Smear': '絵画調オイルスメア',
  'Directional Oil-Bristle Smear — Pushes Thick Wet Paint in Tactile Trails Without Mush':
    '方向性のある油彩剛毛スメア。濁らせずに濡れた絵具を筆跡ごと押し広げて馴染ませます。',

  'Feathered Soften Mop': 'フェザーソフトモップ',
  'Fanned Goat-Hair Feather Mop — Melts Hard Edges Into Gossamer Hair, Wings & Ethereal Blur':
    '扇状に広がる山羊毛モップ筆。硬い境界を柔らかな髪や羽根のような繊細なボケへ溶かし込みます。',

  'Charcoal Tortillon': '木炭用擦筆（トーション）',
  'Rolled Paper Blending Stump — Velvety Charcoal & Chalk Shading Preserving Paper Grain':
    '紙巻きの擦筆（トーション）。紙目を潰さずに木炭やチョークを滑らかな陰影へ擦り広げます。',

  'Hair & Fur Rake Smudge': '髪・毛並みレーキスマッジ',
  'Multi-Strand Fine Hair Rake — Pulls Wispy Curls, Feathers, Fur & Painterly Edge Breakup':
    '繊細な多毛レーキスマッジ。巻き髪の後れ毛や羽根・毛並み、絵画的なエッジの崩しに活躍します。',

  'Craggy Rock & Cliff': '岩肌・断崖テクスチャ',
  'Fractured Angular Cliff Shards — Instant Environment Silhouettes & Weathered Stone Facets':
    '角張った砕岩・断崖シェイプ。背景の岩山シルエットや風化した石肌を一気に構成できます。',

  'Eclipse Smoke & Mist': '黒煙・ミスト雲',
  'Billowing Multi-Lobed Cloud & Smoke Puffs — Volumetric Mist, Fog & Backlit Atmosphere':
    '幾重にも膨らむ雲・煙の塊ブラシ。立体的な霧や黒煙、逆光の空気感を自在に演出できます。',

  'Ember & Dust Spatter': '火の粉・ダスト飛沫',
  'Organic Multi-Drop Flick Spatter — Glowing Embers, Dust Motes, Sea Spray & Paint Specks':
    '有機的な飛沫スプラッター。舞う火の粉、光る塵、水しぶき、絵具の飛び散り表現に最適です。',

  'Raw Canvas Scumble': '生キャンバス・スカンブル',
  'Broken-Color Old Master Canvas Scumble — Mottled Stone Wash & Painterly Ground Patina':
    '古典画風のドライ擦り塗りブラシ。まだらな石壁ウォッシュや味わい深い下地マチエールを作れます。',

  'Gilded Trowel Knife': '金箔トロウェルナイフ',
  'Pointed Diamond Trowel Blade — Crisp Metallic Impasto Scrapes & Sculptural Specular Flecks':
    'ひし形先端のトロウェルナイフ。鋭い金属調の厚塗り削りや彫刻的なハイライト表現に最適です。',

  // ===========================================================================
  // 3c. v6 Expanded Chalk, Realistic Pencil & Master Painterly Catalog
  // ===========================================================================
  'Mechanical Drafting 0.3mm': '製図シャープ 0.3mm',
  'Precision 0.3mm Polymer Graphite — Crisp Technical Drafting Lines & Subtle Paper Tooth':
    '精密な0.3mmポリマー芯。シャープな製図・構造線と繊細な紙の引っかかりを再現します。',

  'Fine HB Graphite': 'HB 細密グラファイト鉛筆',
  'Classic Studio HB Wooden Pencil — Crisp Tapered Construction Lines & Natural Tooth Buildup':
    '王道のHB木製鉛筆。シャープな入り抜き線と自然な紙目の濃淡積み上げに最適です。',

  'Soft 2B Sketching Pencil': '2B スケッチ鉛筆',
  'Hand-Sharpened 2B Artist Pencil — Crisp Upright Sketching & Broad Side-of-Lead Tilt Shading':
    '手削りの2B画用鉛筆。立て描きでは繊細な線、寝かせ描きでは豊かな面シェーディングができます。',

  'Velvety 6B Shading Pencil': 'ベルベット 6B 陰影鉛筆',
  'Lush Velvety 6B Graphite Lead — Broad Side-of-Lead Shading, Hatching & Deep Tonal Shadows':
    '濃く滑らかな6B軟質黒鉛。側面による広い陰影塗り、ハッチング、深い暗部描写に最適です。',

  'Charcoal & Conté Pencil': '木炭＆コンテ鉛筆',
  'Dense Velvety Conté & Wax Pencil — Rich Matte Darks Catching Sanded Paper Tooth':
    '濃密でマットなコンテ＆ワックス鉛筆。サンデッド紙の凹凸を拾う豊かな黒と質感が特徴です。',

  'Dry Vine Charcoal': 'ドライ柳木炭',
  'Snapped Vine Charcoal Bar — Airy Velvety Figure Blocking Over Laid Paper Tooth':
    '折った柳木炭スティック。荒目紙の上を軽やかに滑る、柔らかな人物デッサンの面構成に最適です。',

  'Crisp Compressed Charcoal Point — Razor Anatomy Lines & Deep Core Shadows':
    '硬質な圧縮木炭ポイント。鋭い骨格・構造線から漆黒のコアシャドウまで自在に描けます。',

  'Dusty Sidewalk Chalk': 'ダスティチョーク',
  'Porous Fractured Calcium Chalk — Airy Mineral Tooth, Crumble Edges & Progressive Pressure Fill':
    '多孔質のドライチョーク。鉱物粒子のかすれ、欠けた縁、筆圧で紙目を埋める質感を再現します。',

  'Compressed Pastel Chalk': 'ハードパステルチョーク',
  'Velvety Artist Pastel Chalk — Creamy Dense Pigment Laydown Catching Sanded Board Peaks':
    '滑らかで発色の良い画用パステルチョーク。サンデッドボードの山に濃密な顔料が乗ります。',

  'Square Conté Chalk Stick': '角型コンテ・チョーク',
  'Chamfered Square Conté Block — Crisp Architectural Edge Lines Upright & Wide Planar Shading on Tilt':
    '面取り角型コンテブロック。立てて鋭いエッジ線、傾けて幅広の面塗りを自在に切り替えられます。',

  'Textured Chalk Lay-in': '質感チョーク下塗り',
  'Broad Broken-Tooth Chalk Bar — Sweeping Tonal Planes & Chiaroscuro Atmospheric Underlays':
    '幅広の荒目チョークバー。ダイナミックな明暗の面構成や空気感のある下塗りに最適です。',

  'Worn Beveled Chalk Wedge — Luminous Opaque Highlights Across Toned Paper Grain':
    '角の削れたチョーク片。トーン紙の紙目越しに明るい不透明ハイライトを擦り乗せられます。',

  'Alla-Prima Portrait Hog Flat': 'アラプリマ人物豚毛平筆',
  'Directional Hog-Bristle Portrait Flat — Confident Anatomical Planes, Splayed Bristle Edges & Wet Mixing':
    '方向性のある豚毛ポートレート平筆。立体面の筆致、毛先の割れ、自然なウェット混色を両立します。',

  'Loaded Multi-Tuft Hog Filbert — Buttery Parallel Oil Ridges & Luminous Wet-Into-Wet Flesh Shifts':
    '絵具をたっぷり含んだ豚毛フィルバート。滑らかな平行筆跡と艶やかな肌色のウェット混色を実現します。',

  'Woven-Linen Dry Scumble': '麻布ドライスカンブル',
  'Frayed Dry-Brush Scumble Tuft — Airy Broken Highlights Catching Raised Portrait Linen Weave':
    '毛先の割れたドライスカンブル筆。麻布の織り目の山を拾う軽やかなかすれハイライトを描けます。',

  'Luminous Translucent Classical Glaze — Silky Multi-Pass Flesh Warmth & Deep Umbers Over Linen Tooth':
    '古典画風の透明グレーズ筆。麻布の質感を活かしながら温かみのある肌や深い暗部を重ねられます。',

  'Planar Gouache Bright': '面取りガッシュ平筆',
  'Crisp Matte Gouache Bright Chisel — Angular Realist Planes & Velvet Opaque Body on Primed Panel':
    'エッジの効いたマットガッシュ平筆。下地パネル上で写実的な面分割とベルベット調の不透明塗りを作れます。',

  'Silky Feathered Hair & Wisp': 'シルキー毛先・細髪ブラシ',
  'Tapered Multi-Strand Sable Wisp — Expressive Stray Curls, Eyelashes, Brows & Feathered Hair Edges':
    '繊細な多毛セーブル筆。後れ毛、まつ毛、眉、羽根のように軽やかな髪のエッジ描写に最適です。',

  'Needle-Pointed Kolinsky Sable — Precision Highlights, Crisp Accents, Filigree & Final Polish':
    '針先のように鋭いコリンスキーセーブル細筆。精密なハイライト、装飾細部、最終仕上げに最適です。',

  'Chalk Grain Blender': 'チョーク質感ブレンダー',
  'Folded Chamois Chalk Blender — Smoothly Blends Pastel & Chalk Transitions While Preserving Dry Tooth':
    '折り畳みセーム革チョークブレンダー。ドライな紙目と粒子感を残したままパステル・チョークを滑らかに馴染ませます。',

  'Charcoal & Chalk Tortillon': '木炭・チョーク用擦筆',
  'Rolled Paper Blending Stump — Tooth-Preserving Dry Smudge for Charcoal, Graphite & Pastel':
    '紙巻きの擦筆（トーション）。紙目を潰さずに木炭・鉛筆・パステルを繊細に擦り伸ばします。',

  'Velvet Chamois Softener': 'ベルベットセームぼかし',
  'Supple Suede Chamois Pad — Delicate Tonal Graphite & Portrait Chalk Blending on Sketch Paper':
    '柔らかなスエードセームパッド。画用紙上の鉛筆・チョークの階調を優しく均一に馴染ませます。',

  'Luminous Sfumato Mop': 'スフマートモップ筆',
  'Fanned Goat-Hair Sfumato Mop — Melts Hard Edges Into Seamless Classical Skin & Atmospheric Glow':
    '扇状に広がる山羊毛スフマートモップ筆。硬い境界を古典絵画のような滑らかな肌と空気感へ溶け込ませます。',

  'Sculptural Impasto Oil': '厚塗りインパスト油彩',
  'Creamy Alla-Prima Oil Impasto — Tactile 3D Bristle Ridges, Matte-Satin Sheen & Portrait Linen Tooth':
    'クリーミーなアラプリマ厚塗り油彩。立体的な剛毛マチエール、落ち着いたサテン光沢、麻布の噛みつきを再現します。',

  'Buttery Portrait Oil Filbert — Velvety Wet-Into-Wet Temperature Shifts & Soft Satin Bristle Flow':
    'バターのように滑らかな人物用油彩フィルバート。暖色・寒色のウェット混色と柔らかな筆流れを実現します。',

  'Stiff Separated Bristles — Crisp Parallel Tracks, Paint Exhaustion & Classical Linen Breakup':
    '硬く分かれた剛毛の平行スジ、自然な絵具切れ、古典麻布のかすれを忠実に再現します。',

  'Opaque Springy Flat Bristle Acrylic — Crisp Planar Edges, Low-Glare Satin Relief & Primed Panel Tooth':
    '不透明でコシのあるアクリル平筆。シャープな面エッジ、抑えたサテン凹凸、パネル地の質感を両立します。',

  'Broken Palette Knife': 'ブロークン・パレットナイフ',
  'Sharp-Edged Painting Knife — Clean Impasto Ridges, Painterly Edge Break & Tactile Satin Scrape':
    '鋭いエッジのペインティングナイフ。潔い厚塗りエッジ、絵画的なかすれ、立体的な削り塗りに最適です。',

  'Smooth Matte Opaque Gouache — Gentle Wet Reactivation & Velvety Primed Panel Finish':
    '滑らかで不透明なマットガッシュ。柔らかな再溶解と下地パネル上のベルベット質感を備えます。',

  'Granulating Watercolor Bloom': '分離水彩ブルーム',
  'Translucent Watercolor Bloom — Delicate Wet-Edge Rim & Organic Pigment Settling into Cold-Press Valleys':
    '繊細な水彩境界と中目水彩紙の凹みに顔料が沈殿する自然なグラニュレーションを再現します。',

  'Woven-Canvas Oil Pastel': 'キャンバス・オイルパステル',
  'Creamy Artist Oil Pastel — Rich Toothy Drag Across Woven Portrait Linen with Broad Tilt Shading':
    'クリーミーな画用オイルパステル。麻布の織り目を捉える豊かな質感と傾きによる面塗りが可能です。',

  'Alla-Prima Hog Flat': 'アラプリマ豚毛平筆',
  'Broad Chiseled Alla-Prima Hog Flat — Bold Matte-Satin Oil Planes & Tactile Canvas Weave':
    '幅広カットの豚毛平筆。大胆なマットサテン調の油彩面とキャンバス織り目の手触りを表現します。',

  'Velvety Zero-Gloss Casein Illustration Paint — Opaque Creamy Coverage & Primed Panel Scumble':
    '艶消しのベルベット調カゼイン絵具。不透明でクリーミーな発色とパネル地の擦れ塗りが特徴です。',

  'Pointed Diamond Trowel Blade — Sculptural Impasto Ridges & Tasteful Satin Highlight Scrapes':
    'ひし形先端のトロウェルナイフ。立体的な厚塗り盛り上げと上品なサテンハイライトの削り入れに最適です。',

  'Organic Sponge Stipple': '海綿スポンジ点描',
  'Porous Natural Sea-Sponge Stipple — Organic Foliage, Skin Texture, Mottled Washes & Patina':
    '天然海綿スポンジの多孔質スタンプ。木葉、肌理、まだらウォッシュ、味わい深いマチエール作りに最適です。',

  'Painterly Pigment Spatter': '絵画調顔料スパッタリング',
  'Organic Multi-Drop Flick Spatter — Glowing Embers, Paint Flecks, Sea Spray & Dust Motes':
    '有機的な多粒飛沫スパッタリング。火の粉、絵具の飛沫、水しぶき、空気中の塵の表現に活躍します。',

  'Broken-Color Old Master Canvas Scumble — Mottled Stone Wash & Painterly Linen Ground Patina':
    '古典画風のドライ擦り塗りブラシ。まだらな石肌ウォッシュや麻布の下地マチエールを作れます。',

  'Chalk Dust Atmosphere': 'チョークダスト空気感',
  'Airy Powdery Chalk Haze — Soft Scattered Pastel Grain for Sunbeams, Atmospheric Depth & Soft Vignettes':
    '粉のように柔らかなチョーク霞ブラシ。光の筋、空気遠近、優しいパステル調のビネット表現に最適です。',

  // ===========================================================================
  // 4. Built-in Pro Preset Brushes (proPresetBrushes.ts — 36 Presets)
  // ===========================================================================
  'Soft Tapered Liner': 'ソフト入り抜きライナー',
  'Silky Painted-Ink Sable Nib — Razor Start/End Taper for Hair Wisps, Glasses & Painterly Lineart':
    '滑らかなセーブル調ライナー。シャープな入り抜きで髪のほつれや絵画調の線画に最適です。',

  'Sumi Brush Pen': '墨筆ペン',
  'Expressive Wolf-Hair Fude Brush — Juicy Ink Pools with Organic Dry-Paper Bristle Breakup':
    '表情豊かな狼毛風筆ペン。墨だまりの潤みと紙面での自然なカスレ（掠れ）を再現します。',

  'Silk Thread Multi-Line': '絹糸マルチライン',
  'Flowing 5-Filament Embroidery Ribbon — Curved Gold Veil Patterns, Filigree & Hair Ribbons':
    '5本糸が流れるリボンブラシ。刺繍模様や金細工の装飾、髪のハイライト線に活躍します。',

  'Hair Strand & Lash': '毛束・まつ毛ペン',
  'Gossamer 3-Filament Hair Liner — Natural Flyaway Strands, Wispy Bangs, Brows & Eyelashes':
    '極細の3本毛先ライナー。自然なアホ毛や前髪、眉・まつ毛の繊細な描き込みに最適です。',

  'Vine Charcoal Wash': '柳木炭ウォッシュ',
  'Velvety Soft Willow Charcoal — Sweeping Chiaroscuro Value Washes & Smoky Portrait Grounds':
    '柔らかな柳木炭ブラシ。大胆な明暗の調子づけやスモーキーな下地作りに適しています。',

  'Flat Charcoal Block': '平木炭ブロック',
  'Snapped Square Carbon Stick — Razor Chisel Corner for Planes & Broad Matte Tilt Shading':
    '角型チャコールスティック。鋭い角での面取りと、寝かせた広いマット陰影を自在に切り替えられます。',

  'Conté Crayon': 'コンテクレヨン',
  'Old Master Wax-Mineral Crayon — Creamy Life-Drawing Buildup & Crisp Gesso Tooth':
    '古典デッサン風のコンテクレヨン。クリーミーな重ね塗りと心地よい下地のかすれを再現します。',

  'Animation Sketch Pencil': 'アニメーター鉛筆',
  'Smooth Waxy Col-Erase Rough Pencil — Effortless Gesture Lines, Character Roughs & Clean Tooth':
    '描き心地の軽いラフ用色鉛筆。ジェスチャードローイングやキャラクターのラフ線に最適です。',

  'Hard Square Block-In': 'ハード角筆ブロックイン',
  'Architectural Chisel Square — Crisp Facial Planes, Cast Shadows & Faceted Metallic Reflections':
    'エッジの効いた角筆ブラシ。顔の面構成、落ち影、硬質な金属反射のブロックインに最適です。',

  'Painterly Gouache Flat': '絵画風ガッシュ平筆',
  'Layered Opaque-Watercolor Flat — Overlapping Translucent Cloth Folds with Subtle Wet-Edge Pooling':
    '半透明の重ね塗りに適したガッシュ平筆。布のシワやわずかな水彩境界の重なりを自然に描けます。',

  'Hard Round Pressure Painter': '硬質丸筆（筆圧塗り）',
  'Pro Digital Painting Workhorse — Crisp Tapered Oval with Smooth Pressure Opacity & Perceptual Glazing':
    'デジタルペイントの定番丸筆。滑らかな筆圧不透明度と顔料グレーズで幅広い塗りに対応します。',

  'Silky Hair & Fur Locks': 'シルキー毛束ブラシ',
  'Tapered Multi-Strand Sable Hair Brush — Glossy Layered Bangs, Flowing Locks & Soft Fur':
    '先端がすぼまる多毛セーブルブラシ。艶やかな前髪や流れる毛束、柔らかなファー描写に最適です。',

  'Dry-Brush Hair Sheen': 'ドライブラシ天使の輪',
  'Textured Flat Highlight Bristle + Mineral Dual Brush — Luminous Crown Hair Sheen & Silk Shimmer':
    '質感平筆とデュアルブラシによるハイライト専用筆。髪の艶（天使の輪）や絹の光沢を自然に描けます。',

  'Expressive Concept Bristle': 'エクスプレッシブ剛毛',
  '4-Tip Fractured Hog-Bristle + Dual Tooth — Sweeping Fantasy Cloaks, Moody Skies & Bold Concept Strokes':
    '4種の割れ豚毛先端とデュアル質感による表現力豊かな剛毛。マントや空、大胆なコンセプト画に最適です。',

  'Wedge & Chisel Painter': 'くさび平筆ペインター',
  'Asymmetric Diagonal Bevel Wedge — Razor Architectural Leading Corner & Soft Feathered Gouache Heel':
    '斜めカットの非対称くさび筆。鋭い先端エッジと柔らかい後端のボケを1ストロークで両立します。',

  'Soft Watercolor Wash': 'ソフト水彩ウォッシュ',
  'Organic Translucent Mop Glaze — Wet-Edge Pigment Pooling & Delicate Cold-Press Bloom':
    '透明感のあるモップ筆ウォッシュ。水彩境界の縁溜まりと中目水彩紙のにじみを繊細に再現します。',

  'Silky Blush & Skin Airbrush': 'シルキーチーク＆肌エアブラシ',
  'Perceptual Subsurface Skin Airbrush — Luminous Cheek Blush, Nose Warmth & Silky Atmospheric Halos':
    '血色感を引き出す肌用エアブラシ。頬のチークや鼻先の赤み、柔らかな光のにじみに最適です。',

  'Metallic & Gold Impasto': 'メタリック＆ゴールド厚塗り',
  'Crisp Hammered-Facet Lozenge — Gold Coins, Chrome Chokers, Wet Lip Highlights & Eye Catchlights':
    '硬質なひし形ファセット筆。金装飾や金属光沢、濡れた唇のハイライト、瞳の光点に最適です。',

  'Charcoal Blending Stump': '擦筆（さっぴつ）',
  'Rolled-Paper Tortillon Stump — Rubs Charcoal & Graphite into Velvety Shadows While Keeping Paper Tooth':
    '紙巻きの擦筆ブレンダー。紙の凹凸を残したまま木炭や鉛筆をベルベット状の陰影へ擦り広げます。',

  'Painterly Gouache Melter': 'ガッシュなじませ平筆',
  'Feathered Flat Gouache Blender — Softens Hard Folds & Hair-to-Skin Transitions Without Plastic Blur':
    'プラスチック的なぼやけを避けつつ、服のシワや髪と肌の境界を絵画的に柔らかくつなぐブレンダーです。',

  'Atmospheric Mist & Smoke Smudge': '霧・煙スマッジ',
  'Turbulent Cloud-Wisp Smudger — Pulls Paint into Curling Dark Smoke, Magic Vapor & Drifting Fog':
    'うねる雲状のスマッジブラシ。絵具を引き延ばして立ち昇る煙や魔法の蒸気、漂う霧を表現できます。',

  'Palette Knife Smudge': 'パレットナイフスマッジ',
  'Sharp-Edged Knife Scraper Blender — Pulls Crisp Architectural Paint Planes, Water & Cloth Streaks':
    '鋭いエッジで絵具を削り伸ばすナイフブレンダー。硬質な面や水面、布のシャープな筋描きに最適です。',

  'Wide Hog-Bristle Flat': 'ワイド豚毛平筆',
  'Broad Chiseled Alla-Prima Hog Flat — Bold Architectural 3D Oil Planes with Crisp Paint Ridges':
    '幅広の豚毛平筆。力強い3D油彩のマチエールとシャープな筆跡エッジで面を一気に構成できます。',

  'Splayed Bristle Fan': '広がり剛毛ファン筆',
  'Wide Splayed Physical Fan Brush — Organic Foliage, Pine Needles, Grass & Expressive Hair Sweeps':
    '毛先が広がった物理ファンブラシ。木の葉、針葉、草むら、大胆な髪の動きの表現に活躍します。',

  'Sumi Ink Wash': '水墨ウォッシュ',
  'Fluid East Asian Sumi Bristle — Rich Wet-Edge Paper Bloom with Dry Flying-White Exhaustion':
    '瑞々しい東洋墨筆。紙への豊かなにじみと、筆速・絵具切れによる飛白（かすれ）を再現します。',

  'Matte Casein & Tempera': 'マットカゼイン＆テンペラ',
  'Velvety Zero-Gloss Casein Illustration Paint — Opaque Creamy Coverage & Dry Gesso Scumble':
    '艶消しのカゼイン・テンペラ絵具。不透明でクリーミーな発色とドライなジェッソかすれが魅力です。',

  'Painterly Canopy Leaves': '絵画風木の葉ブラシ',
  '4-Tip Hand-Painted Botanical Leaves — Scattered Forest Canopies with Subtle Sunlight Color Jitter':
    '4種の手描き葉先端による木立ブラシ。木漏れ日を感じさせる自然な色変化で森の樹冠を描けます。',

  'Bokeh Soft Leaves': 'ボケ前景リーフ',
  'Out-of-Focus Depth-of-Field Leaves — Cinematic Foreground Framing & Drifting Wind-Blown Foliage':
    '被写界深度のボケを再現した木の葉ブラシ。映画的な前景フレームや風に舞う葉の演出に最適です。',

  'Skin Freckles & Pores': 'そばかす・肌質感',
  '4-Tip Organic Micro-Constellations — Realistic Portrait Freckles, Nose-Bridge Speckle & Skin Pores':
    '4種の微細パターンでリアルなそばかすや鼻筋の点描、自然な肌の毛穴感を加えます。',

  'Dark Smoke & Vapor': '黒煙・ヴェイパー',
  '4-Tip Domain-Warped Turbulent Smoke + Dual Erosion Mask — Necrotic Tendrils, Fog & Magic Mist':
    'うねる煙先端と浸食デュアルマスクにより、立ち込める黒煙や霧、魔法の瘴気を描けます。',

  'Craggy Rock & Weathered Bone': '岩肌・風化テクスチャ',
  '4-Tip Fractured Mineral Shards + Dual Tooth — Jagged Mountains, Skull Pauldrons & Ancient Metal':
    '4種の砕石先端とデュアル質感で、ごつごつした岩山や風化した骨・古金属の質感を描き出します。',

  'Ash, Embers & Ink Spatter': '灰・火の粉・飛沫',
  '4-Tip Organic Splatter Constellations — Swirling Fire Embers, Volcanic Ash, Snow & Ink Spray':
    '4種の有機的な飛沫パターン。舞い上がる火の粉、火山灰、雪、インクの飛び散り表現に最適です。',

  'Painterly Cumulus Clouds': '絵画風入道雲',
  '4-Tip Sculpted Sky Puffs — Crisp Sunlit Upper Billows & Soft Atmospheric Bases for Epic Skies':
    '光を受けるくっきりした輪郭と柔らかな雲底を併せ持つ、4先端構成の入道雲ブラシです。',

  'Woven Cloth & Brocade Grain': '織物・ブロケード質感',
  'Cross-Woven Textile & Twill Pad — Embroidered Sleeves, Medieval Cloaks & Tapestry Weave Highlights':
    '綾織り・織布パターンの質感ブラシ。刺繍入りの衣装やマント、タペストリーの織り目表現に最適です。',

  'Luminous Magic & Rim Glow': '魔法発光・リムグロウ',
  'Optical Add-Glow Point-Spread Bloom — Glowing Magic Lanterns, Backlit Rim Light & Sunbeams':
    '加算（発光）による光の広がりブラシ。魔法の光、ランタン、逆光のリムライトや光芒に最適です。',

  'Fine Film & Stipple Dust': 'フィルム粒子・微細ダスト',
  '3-Tip Stochastic Micro-Stipple Dust — Tactile Portrait Film Grain, Dust Motes & Subtle Finish':
    '3種の微細点描粒子。仕上げのフィルムグレインや宙に舞う塵、絵画的な手触りを加えます。',

  // ===========================================================================
  // 5. Built-in Decoration Brushes (decorationBrushes.ts — 26 Presets)
  // ===========================================================================
  Building: 'ビル群',
  'Multi-tip manga cityscape buildings with primary outline and secondary fill':
    '描画色の主線と背景色の塗りで描ける、複数先端の漫画向け街並み・ビル群ブラシです。',

  Cloud: '雲',
  'Soft scattered cloud clusters for sky backgrounds':
    '空の背景に使える柔らかな雲の散布ブラシです。',

  Grass: '草むら',
  'Randomized grass tuft scatter for ground and foliage':
    '地面や茂みに使えるランダム散布の草むらブラシです。',

  Trees: '木立・森林',
  'Multi-tip tree silhouettes for instant forest backgrounds':
    '素早く森の背景を描ける複数先端の樹木シルエットブラシです。',

  'Star Lace': '星柄レース',
  'Continuous ribbon star-pattern lace trim':
    '星模様が連なるリボン型のレースブラシです。',

  'Sakura Lace': '桜レース',
  'Continuous ribbon cherry-petal lace trim':
    '桜の花びら模様が連なるリボン型レースブラシです。',

  'Cross Lace': 'クロスレース',
  'Continuous ribbon gothic cross lace trim':
    'ゴシック調の十字架模様が連なるリボン型レースブラシです。',

  'Rope Ribbon': 'ロープリボン',
  'Dual-tone twisted rope ribbon trim':
    '2色対応のねじりロープ飾りリボンブラシです。',

  'Sheer Scallop': 'シアースカラップ',
  'Dual-tone delicate sheer scalloped lace ribbon':
    '2色対応の繊細な透け感スカラップレースリボンです。',

  'Scallop Trim Lace': 'スカラップ縁レース',
  'Dual-tone scalloped trim lace ribbon':
    '2色対応のスカラップ縁取りレースリボンです。',

  'Scallop Lace': 'スカラップレース',
  'Dual-tone classic scallop lace ribbon':
    '2色対応の定番スカラップレースリボンです。',

  'Ornate Scallop': '装飾スカラップ',
  'Dual-tone ornate scalloped lace ribbon':
    '2色対応の華やかな装飾スカラップレースリボンです。',

  'Simple Lace': 'シンプルレース',
  'Dual-tone clean simple lace trim ribbon':
    '2色対応のすっきりしたシンプルレースリボンです。',

  'Decorative Rope': '飾りロープ',
  'Dual-tone braided decorative cord ribbon':
    '2色対応の編み込み飾り紐リボンブラシです。',

  'Rose Trim': 'ローズ縁レース',
  'Dual-tone rose floral lace trim ribbon':
    '2色対応のバラ模様レースリボンブラシです。',

  'Standard Lace 1': '標準レース 1',
  'Detailed eyelet ribbon lace trim':
    '細かなアイレット模様のリボンレースです。',

  'Standard Lace 2': '標準レース 2',
  'Wide floral scallop ribbon lace':
    '幅広の花柄スカラップリボンレースです。',

  'Standard Lace 3': '標準レース 3',
  'Fine scalloped border ribbon lace':
    '繊細なスカラップ縁のリボンレースです。',

  'Standard Lace 4': '標準レース 4',
  'Ornate embroidery ribbon lace':
    '華やかな刺繍調のリボンレースです。',

  'Standard Lace 5': '標準レース 5',
  'Delicate frill border ribbon lace':
    '繊細なフリル縁のリボンレースです。',

  'Standard Lace 6': '標準レース 6',
  'Layered crochet ribbon lace':
    '重なり合うかぎ針編み風のリボンレースです。',

  'Classic Lace': 'クラシックレース',
  'Classic frilled ribbon lace':
    'クラシックなフリル付きリボンレースです。',

  Bloodstain: '血しぶき',
  'Multi-tip directional splatter and bloodstain spray':
    '複数先端による方向性のある飛沫・血しぶき散布ブラシです。',

  Cherry: '桜吹雪',
  'Dual-tone fluttering cherry blossom petals':
    '2色対応の舞い散る桜の花びらブラシです。',

  Feather: 'ぼかし',
  'Multi-tip floating feathers with gentle spray scatter':
    '複数先端でふんわり舞う羽根の散布ブラシです。',

  Roses: 'バラの花',
  'Multi-tip dual-tone blooming roses scatter':
    '2色対応・複数先端の咲き誇るバラ散布ブラシです。',

  // ===========================================================================
  // 6. Surface Texture Library, Gradient Presets, Pressure Curve & Font Labels
  // ===========================================================================
  'Linen Canvas': '麻キャンバス',
  'High-DPI woven primed Belgian linen with spun fibers & slubs':
    '繊維の節と織り目を緻密に再現した下地塗りベルギー麻キャンバスです。',

  'Coarse Burlap': '粗目ジュート布',
  'Heavy twisted-yarn rustic canvas weave with deep valleys':
    '太い撚り糸と深い凹みを持つ素朴な粗目キャンバスです。',

  'Fine Cotton': '細目綿キャンバス',
  'Smooth tight-weave primed cotton duck with gesso micro-tooth':
    'きめ細かく織られた綿キャンバスにジェッソの微細な肌理を加えた紙質です。',

  'Cold-Press Paper': '水彩紙（中目）',
  'Domed cotton fibers with granulating micro-valleys':
    '顔料が沈殿しやすい微細な凹みを持つコットン水彩紙（中目）です。',

  'Rough Pastel': '荒目パステル紙',
  'Toothy laid charcoal and pastel paper with crisp ridges':
    'シャープな畝と強い引っかかりを持つ木炭・パステル向け荒目紙です。',
  'Toothy laid charcoal and pastel paper with organic hand-drifted ribs':
    '自然な手漉きの畝と強い引っかかりを持つ木炭・パステル向け荒目紙です。',

  'Gesso Board': 'ジェッソボード',
  'Cross-brushed primed wood panel with fine bristle striations':
    '刷毛目を交差させて下地塗りした木製パネル（ジェッソボード）です。',

  'Stipple Grain': '点描グレイン',
  'Organic high-DPI mineral & fine film grain':
    '高精細な鉱物粒子と微細なフィルムグレインの紙質です。',

  'Sketch Tooth': 'スケッチ画用紙',
  'Natural dual-scale cold-press cotton graphite drawing paper':
    '大小2層の自然な凹凸を持つコットン画用紙。鉛筆スケッチの紙目表現に最適です。',

  'Sanded Pastel': 'サンデッドパステル紙',
  'Fine mineral-grit sanded chalk and pastel board with crisp micro-peaks':
    '微細な鉱物粒子を塗布したサンデッド紙。チョークやパステルがシャープに引っかかります。',

  'Portrait Linen': 'ポートレート麻布',
  'Tight classical portrait linen with organic hand-loomed weave':
    '古典肖像画向けのきめ細かな手織り麻キャンバスです。',

  'Primed Panel': '下地塗り木パネル',
  'Gessoed vertical wood painting panel with subtle luminous grain':
    '繊細な縦木目と柔らかな光沢感を持つジェッソ下地塗り木製パネルです。',

  'Surface Texture': '紙質テクスチャ',

  // Gradient Presets
  'FG to BG': '描画色から背景色',
  'FG to Clear': '描画色から透明色',
  Sunset: '夕焼け',
  Chrome: 'クローム',
  Spectrum: 'スペクトラム',

  // Pressure Curve Preset Labels
  'G-Pen S-Curve': 'Gペン S字カーブ',
  'Soft Touch': 'ソフトタッチ',
  'Firm Nib': '硬めのペン先',
  'Steep Threshold': '急峻なしきい値',

  // Text Font Preset Labels
  'Sans Clean': 'サンセリフ（標準）',
  'Segoe UI / System': 'Segoe UI / システム',
  'Arial / Helvetica': 'Arial / Helvetica',
  'Georgia Serif': 'Georgia セリフ',
  'Manga / Comic': '漫画・コミック',
  'Impact (SFX)': 'Impact（擬音・見出し）',
  Monospace: '等幅フォント',
  'Japanese Gothic (游ゴシック)': '日本語ゴシック（游ゴシック）',
  'Japanese Mincho (游明朝)': '日本語明朝（游明朝）',
  'Japanese UI Sans (BIZ UDゴシック)': '日本語UIゴシック（BIZ UD）',
  'Japanese Manga (明朝・縦書き)': '日本語漫画（明朝・縦書き）',

  // ===========================================================================
  // 7. Sub-Tool List, Groups, Drag & Drop, Context Menus & Shortcuts
  // ===========================================================================
  'Sub Tool': 'サブツール',
  'Sub Tool Group': 'サブツールグループ',
  'Sub Tool Shortcut': 'サブツールショートカット',
  'Sub Tool options for {name} (move group, shortcut, export)':
    '「{name}」のサブツール設定（グループ移動・ショートカット・書き出し）',
  '+ Add Sub Tools': '+ サブツールを追加',
  '+ Create New Group': '+ 新規グループを作成',
  'New Group': '新規グループ',
  'New Group with Brush...': 'ブラシ付きで新規グループ作成...',
  'Custom Group {n}': 'カスタムグループ {n}',
  'Create Custom Sub Tool Group': 'カスタムサブツールグループを作成',
  'Create Custom Sub Tool Group (click or Ctrl+drag any brush here)':
    'カスタムサブツールグループを作成（クリック、またはブラシをCtrl+ドラッグ）',
  'Created Sub Tool group "{name}"': 'サブツールグループ「{name}」を作成しました',
  'Created "{group}" with "{brush}"': '「{brush}」を含むグループ「{group}」を作成しました',
  'Rename Group': 'グループ名を変更',
  'Delete Group': 'グループを削除',
  'Delete Sub Tool Group': 'サブツールグループを削除',
  'Delete custom group "{name}"?': 'カスタムグループ「{name}」を削除しますか？',
  'Deleted group "{name}"': 'グループ「{name}」を削除しました',
  'This removes the empty custom Sub Tool group.':
    '空のカスタムサブツールグループを削除します。',
  'Its 1 sub tool will safely return to their default sections.':
    '含まれる1個のサブツールは元のセクションに安全に戻されます。',
  'Its {count} sub tools will safely return to their default sections.':
    '含まれる{count}個のサブツールは元のセクションに安全に戻されます。',
  'Delete Group and Brushes':
    'グループとブラシを削除',
  'Delete group "{name}" together with its brushes ({count})?':
    'グループ「{name}」をブラシ（{count}個）ごと削除しますか？',
  'This permanently removes the brushes from your library and cannot be undone. Default brushes return to their sections.':
    'ブラシはライブラリから完全に削除され、元に戻せません。初期ブラシは元のセクションに戻ります。',
  'Its brushes are kept, and imported ones move to "Imported". To remove them too, use "Delete Group and Brushes".':
    'ブラシは削除されず、読み込んだブラシは「読み込み」に移動します。ブラシも削除するには「グループとブラシを削除」を使ってください。',
  'Delete All Imported Brushes':
    '読み込んだブラシをすべて削除',
  'Delete all brushes in "Imported" ({count})?':
    '「読み込み」のブラシ（{count}個）をすべて削除しますか？',
  'This permanently removes them from your library and cannot be undone. Brushes in other groups are not affected.':
    'ライブラリから完全に削除され、元に戻せません。ほかのグループのブラシには影響しません。',
  'Deleted brushes: {count}':
    '削除したブラシ: {count}個',
  'Cancel creating group': 'グループ作成をキャンセル',
  'Group Shortcut': 'グループショートカット',
  'Group Tag Color': 'グループタグカラー',
  'Group shortcut: {shortcut}': 'グループショートカット: {shortcut}',
  'Group: {name}': 'グループ: {name}',
  'Tag:': 'タグ:',
  'Color {label}': 'カラー: {label}',
  'Move Group Left': 'グループを左へ移動',
  'Move Group Right': 'グループを右へ移動',
  'Move to Sub Tool Group': 'サブツールグループへ移動',
  'Move to {group}': '「{group}」へ移動',
  'Moved "{name}" to "{group}"': '「{name}」を「{group}」に移動しました',
  'Return to Default Section': '元のセクションに戻す',
  'Returned "{name}" to default section': '「{name}」を元のセクションに戻しました',
  'Add or manage brushes in "{name}"': '「{name}」のブラシを追加・管理',
  'Assign brushes to “{name}”': '「{name}」にブラシを割り当て',
  'Ctrl+drag any brush here or add sub tools':
    'ここにブラシをCtrl+ドラッグするか、サブツールを追加してください',
  'Ctrl+drag any brush here to add to {label}':
    'ここにブラシをCtrl+ドラッグして「{label}」に追加',
  'Show all Sub Tool groups': 'すべてのサブツールグループを表示',
  'Show all Decoration sub tools': 'すべてのデコレーションサブツールを表示',
  '{label} sub tools — Ctrl+drag any brush here to move it into {label}':
    '{label}のサブツール — ブラシをCtrl+ドラッグして「{label}」に移動',
  '{label} decoration brushes — Ctrl+drag any brush here to move it into {label}':
    '{label}のデコレーションブラシ — ブラシをCtrl+ドラッグして「{label}」に移動',
  'Imported & custom brushes — Ctrl+drag any brush here to move it into Imported':
    '読み込み・カスタムブラシ — ブラシをCtrl+ドラッグして「読み込み」に移動',
  '{name} (double-click to rename, right-click for options)':
    '{name}（ダブルクリックで名前変更・右クリックでオプション）',
  '{name}{shortcut} — Ctrl+drag brushes here or right-click for options':
    '{name}{shortcut} — ブラシをCtrl+ドラッグ、または右クリックでオプション',
  '{name} — {desc}{shortcut} · Ctrl+drag to move or reorder':
    '{name} — {desc}{shortcut} · Ctrl+ドラッグで移動・並び替え',
  '{name}{shortcut} · Ctrl+drag to move or reorder':
    '{name}{shortcut} · Ctrl+ドラッグで移動・並び替え',
  'Reorder (before)': '並び替え（前へ）',
  'Reorder (after)': '並び替え（後ろへ）',
  '{badge} brush': '{badge}ブラシ',
  'Options for "{name}"': '「{name}」のオプション',
  'Options for {name}': '{name}のオプション',
  'Create New Brush in Brush Studio': 'ブラシスタジオで新規ブラシを作成',
  'Edit Active Brush in Brush Studio': '選択中のブラシをブラシスタジオで編集',
  'Edit in Brush Studio': 'ブラシスタジオで編集',
  'Open Brush Studio': 'ブラシスタジオを開く',
  'Open Full Brush Studio': 'ブラシスタジオを開く',
  'New Natural Brush': '新規リアル画材ブラシ',
  'New Decoration Brush': '新規デコレーションブラシ',
  'Custom Brush': 'カスタムブラシ',
  '{name} Copy': '{name} のコピー',
  'Duplicate Active Brush': '選択中のブラシを複製',
  'Reset Brush to Default': 'ブラシを初期設定に戻す',
  'Reset Active Brush to Default': '選択中のブラシを初期設定に戻す',
  'Reset brush to default': 'ブラシを初期設定に戻す',
  'Brush reset to default': 'ブラシを初期設定に戻しました',
  'Delete Brush': 'ブラシを削除',
  'Are you sure you want to delete this brush?': 'このブラシを削除してもよろしいですか？',
  'This permanently removes the brush from your library and cannot be undone.':
    'ライブラリから完全に削除されます。この操作は元に戻せません。',
  'Delete Selected Brushes': '選択したブラシを削除',
  'Delete the selected brushes ({count})?': '選択したブラシ（{count} 個）を削除しますか？',
  'Your own and imported brushes ({count}) are removed permanently. This cannot be undone.':
    '自作・読み込んだブラシ（{count} 個）は完全に削除されます。この操作は元に戻せません。',
  'Selected: {count}': '選択中: {count}',
  'Cancel Brush Selection (Esc)': 'ブラシの選択を解除 (Esc)',
  'Select Several Brushes': '複数のブラシを選択',
  'Ctrl+click or Shift+click brushes to select several':
    'Ctrl+クリックまたは Shift+クリックで複数のブラシを選択',
  "Don't ask again until Ink Studio is restarted": 'Ink Studio を再起動するまで確認しない',
  'Never ask again (can be turned back on in Settings)': '今後確認しない（設定で元に戻せます）',
  'Import Brush': 'ブラシを読み込み',
  'Import Brush...': 'ブラシを読み込み...',
  'Import Brush (.inkb, .sut, .sutg)': 'ブラシを読み込み (.inkb, .sut, .sutg)',
  'Drop .inkb / .sut / .sutg': '.inkb / .sut / .sutg をドロップ',
  'Importing...': '読み込み中...',
  'Import failed': '読み込みに失敗しました',
  'Brush Import Failed': 'ブラシの読み込みに失敗しました',
  'Failed to import brush file.': 'ブラシファイルの読み込みに失敗しました。',
  'Import warning': '読み込みの注意',
  'Imported custom brush': 'カスタムブラシを読み込みました',
  'Imported "{name}"': '「{name}」を読み込みました',
  'Imported brush "{name}"': 'ブラシ「{name}」を読み込みました',
  'No brushes were found in this file.': 'このファイルにブラシが見つかりませんでした。',
  'Imported {count} brushes into "{group}"': '{count} 個のブラシを「{group}」に読み込みました',
  'Imported {count} brushes into "{group}" ({skipped} other tools skipped)':
    '{count} 個のブラシを「{group}」に読み込みました（他のツール {skipped} 個はスキップ）',
  'Imported "{name}" into "{group}"': '「{name}」を「{group}」に読み込みました',
  'Imported "{name}" (Notice: {notice})': '「{name}」を読み込みました（注意: {notice}）',
  'Imported "{name}" with {count} CSP import notices':
    '「{name}」を読み込みました（CSP読み込み注意: {count}件）',
  'Imported "{name}" with {count} CSP import notices — check inspector':
    '「{name}」を読み込みました（CSP読み込み注意: {count}件 — インスペクターで確認）',
  '1 CSP import notice': 'CSP読み込み注意 1件',
  '{count} CSP import notices': 'CSP読み込み注意 {count}件',
  'CSP Import Notices ({count})': 'CSP読み込み注意（{count}件）',
  'Export (.inkb)': '書き出し (.inkb)',
  'Export .inkb': '.inkb 書き出し',
  'Export Brush (.inkb)': 'ブラシを書き出し (.inkb)',
  'Export Active Brush (.inkb)': '選択中のブラシを書き出し (.inkb)',
  'Exported {fileName}': '{fileName} を書き出しました',
  'Export failed': '書き出しに失敗しました',
  'Brush Export Failed': 'ブラシの書き出しに失敗しました',
  'Failed to export brush.': 'ブラシの書き出しに失敗しました。',
  'Saved brush "{fileName}"': 'ブラシ「{fileName}」を保存しました',
  'Saved preset "{name}"': 'プリセット「{name}」を保存しました',

  // Sub-Tool Shortcut Modal
  'Set Shortcut...': 'ショートカットを設定...',
  'Set Shortcut for {target}': '「{target}」のショートカット設定',
  'Close shortcut recorder': 'ショートカット設定を閉じる',
  'Current:': '現在の設定:',
  'Press any key combination...': '任意のキーの組み合わせを押してください...',
  'Supports Ctrl, {osKey}, Shift, Alt · Esc to cancel':
    'Ctrl・{osKey}・Shift・Alt に対応 · Esc でキャンセル',
  '+ {osKey} Key': '+ {osKey} キー',
  '+ {osKey} Key (Active)': '+ {osKey} キー（有効）',
  'Toggle {osKey} key modifier for the next key press':
    '次のキー入力に対する {osKey} 修飾キーを切り替えます',
  '{shortcut} is already assigned to {targets}. Replace it?':
    '{shortcut} はすでに {targets} に割り当てられています。置き換えますか？',
  Replace: '置き換え',
  'Clear Shortcut': 'ショートカットを解除',
  'Shortcut assigned: {shortcut}': 'ショートカットを設定しました: {shortcut}',
  'Shortcut cleared': 'ショートカットを解除しました',
  'Shortcut: {shortcut}': 'ショートカット: {shortcut}',

  // ===========================================================================
  // 8. Quick Brush Panel & Settings
  // ===========================================================================
  'Quick Brush Panel': 'クイックブラシパネル',
  'Quick-Access Brush Panel': 'クイックブラシパネル',
  'Quick Brush Panel Settings': 'クイックブラシパネル設定',
  'Quick-Access Brush Panel Settings': 'クイックブラシパネル設定',
  'Close Quick Brush Settings': 'クイックブラシ設定を閉じる',
  'Show Quick-Access Brush Panel (Shift+B)': 'クイックブラシパネルを表示 (Shift+B)',
  'Hide Quick-Access Brush Panel (Shift+B)': 'クイックブラシパネルを非表示 (Shift+B)',
  'Hide Quick Brush Panel': 'クイックブラシパネルを非表示',
  'Hide Quick Brush Panel (Shift+B)': 'クイックブラシパネルを非表示 (Shift+B)',
  'Quick Brush Panel hidden (Shift+B to reopen)':
    'クイックブラシパネルを非表示にしました（Shift+B で再表示）',
  'Lock Quick Brush Panel': 'クイックブラシパネルをロック',
  'Unlock Quick Brush Panel': 'クイックブラシパネルのロック解除',
  'Quick Brush Panel locked': 'クイックブラシパネルをロックしました',
  'Quick Brush Panel unlocked': 'クイックブラシパネルのロックを解除しました',
  'Lock Panel Position & Brushes': 'パネル位置とブラシ構成をロック',
  'Lock position & brush list': '位置とブラシ一覧をロック',
  'Panel locked — unlock to drag or flip orientation':
    'ロック中 — 解除すると移動や向きの切替ができます',
  'Drag to move panel • Double-click to flip Vertical / Horizontal':
    'ドラッグで移動 • ダブルクリックで縦・横を切り替え',
  'Panel Settings': 'パネル設定',
  'Panel Label': 'パネルラベル',
  'Panel Opacity': 'パネル不透明度',
  'Show panel label (horizontal)': 'パネルラベルを表示（横向き時）',
  'Show brush names': 'ブラシ名を表示',
  'Category color accents': 'カテゴリー色アクセントを表示',
  'Show Hide/Show UI button on bar': 'バーにUI表示切替ボタンを表示',
  'Keep visible when UI hidden (Tab)': 'UI非表示時（Tab）も表示を維持',
  'Stay on canvas when all palettes are hidden':
    'パレット一括非表示中もキャンバス上に表示を維持します',
  'Show All Palettes': 'すべてのパレットを表示',
  'Show All Palettes (Tab)': 'すべてのパレットを表示 (Tab)',
  'Hide All Other Palettes': '他のパレットをすべて非表示',
  'Hide All Other Palettes (Tab)': '他のパレットをすべて非表示 (Tab)',
  'Snap to Edge': '端にスナップ',
  'Reset Panel': 'パネルをリセット',
  'Quick Brush Panel reset to defaults': 'クイックブラシパネルを初期設定に戻しました',
  Orientation: '向き',
  'Tile Size': 'タイルサイズ',
  'Preview Style': 'プレビュー表示',
  'Stroke Curve': 'ストローク曲線',
  'Pinned ({count})': 'ピン留め（{count}）',
  'Brushes ({count})': 'ブラシ（{count}）',
  'Add Active': '使用中を追加',
  'Active Pinned': '使用中は追加済',
  '+ Pin Eraser': '+ 消しゴムを追加',
  'Eraser Pinned': '消しゴム追加済',
  'Clear all pinned brushes': 'ピン留めブラシをすべて解除',
  'No brushes pinned yet. Pick any brush below or click the star in Sub Tool.':
    'ピン留めされたブラシはありません。下から選択するか、サブツールの星アイコンをクリックしてください。',
  'Add brushes to Quick-Access Brush Panel': 'クイックブラシパネルにブラシを追加',
  'Add {name} to Quick Brush Panel': '「{name}」をクイックブラシパネルに追加',
  'Added "{name}" to Quick Brush Panel': '「{name}」をクイックブラシパネルに追加しました',
  'Added "{name}" to Quick Brushes': '「{name}」をクイックブラシに追加しました',
  '"{name}" is already in Quick Brushes': '「{name}」はすでにクイックブラシに追加されています',
  'Pin to Quick Brushes': 'クイックブラシにピン留め',
  '+ Pin to Quick Brushes': '+ クイックブラシにピン留め',
  'Unpin from Quick Brushes': 'クイックブラシから解除',
  'Remove from Quick Brushes': 'クイックブラシから削除',
  'Remove from Panel': 'パネルから削除',
  'Remove {name}': '「{name}」を削除',
  'Remove {name} from Quick Brush Panel': '「{name}」をクイックブラシパネルから削除',
  'Remove {name} from Quick Brushes': '「{name}」をクイックブラシから削除',
  'Removed "{name}" from Quick Brush Panel': '「{name}」をクイックブラシパネルから削除しました',
  'Removed "{name}" from Quick Brushes': '「{name}」をクイックブラシから削除しました',
  'Manage Brushes...': 'ブラシを管理...',
  'Search brushes...': 'ブラシを検索...',
  'Search brushes to add...': '追加するブラシを検索...',
  'Search brush presets': 'ブラシプリセットを検索',
  'No matching brushes': '一致するブラシがありません',
  'Move Up': '上へ移動',
  'Move Down': '下へ移動',
  'Move Left': '左へ移動',
  'Move Right': '右へ移動',
  'Move earlier': '前へ移動',
  'Move later': '後ろへ移動',

  // ===========================================================================
  // 9. Brush Size Palette, Floating Brush Pill, Pressure Curve & Pigment Blend
  // ===========================================================================
  'Brush Size': 'ブラシサイズ',
  'Brush size [{name}]': 'ブラシサイズ [{name}]',
  'Brush Size Options': 'ブラシサイズオプション',
  'Current: {size} px': '現在: {size} px',
  'Reset Size to Default': 'サイズを初期値に戻す',
  'Brush Size ([ / ]): {size}px': 'ブラシサイズ ([ / ]): {size}px',
  'Brush Size: {size}px (Drag · Shift for fine · Double-click to reset)':
    'ブラシサイズ: {size}px（ドラッグ・Shiftで微調整・ダブルクリックでリセット）',
  'Opacity: {pct}% (Drag · Shift for fine · Double-click to reset)':
    '不透明度: {pct}%（ドラッグ・Shiftで微調整・ダブルクリックでリセット）',
  'Strength: {pct}% (Drag · Shift for fine · Double-click to reset)':
    '強さ: {pct}%（ドラッグ・Shiftで微調整・ダブルクリックでリセット）',
  'Active Color (Click to swap Primary/Secondary)':
    '選択中の色（クリックで描画色・背景色を入れ替え）',
  'Swap Primary and Secondary Colors': '描画色と背景色を入れ替え',
  'Paint with Transparent Ink (C)': '透明色で描画（消しゴム効果）(C)',
  'Erase Ink': '透明色',
  'Color On': '描画色',

  // Pressure Curve Editor
  'Global Pen Pressure Curve': '筆圧検知レベルの調整',
  'Output Y / Input X': '出力 Y / 入力 X',
  'Input 0%': '入力 0%',
  'In {inPct}% -> Out {outPct}%': '入力 {inPct}% → 出力 {outPct}%',
  'Live Stylus Test Strip': 'ライブ筆圧テスト',
  'Clear test strip': 'テスト領域をクリア',
  'Draw with pen (or drag left-to-right with mouse) to test size & opacity':
    'ペンで描く（またはマウスで左右にドラッグ）とサイズと不透明度を確認できます',
  'Click curve to add point, drag to adjust, double-click interior point to remove':
    'クリックで点を追加、ドラッグで調整、中間点をダブルクリックで削除',

  // Pigment Blend Control
  'Color Blending': '色混ぜ方式',
  Blending: '混色方式',
  'Pigment Strength': '顔料強度',
  Pigment: '顔料',
  Regular: '通常RGB',
  'Blue + Yellow': '青 + 黄',
  'Navy + White': '紺 + 白',
  'Crimson + Yellow': '深紅 + 黄',
  'FG + BG': '描画色 + 背景色',
  '{pair} (Pigment {pct}%) — Click to cycle preview colors':
    '{pair}（顔料 {pct}%）— クリックでプレビュー色を切替',
  '{pair} (Regular RGB) — Click to cycle preview colors':
    '{pair}（通常RGB）— クリックでプレビュー色を切替',

  // ===========================================================================
  // 10. Brush Studio Modal, Scratchpad, Primary & Secondary Tabs
  // ===========================================================================
  'Brush Studio': 'ブラシスタジオ',
  'Brush Studio — {name}': 'ブラシスタジオ — {name}',
  'Brush Studio Sections': 'ブラシスタジオ項目',
  'Close Brush Studio (Esc)': 'ブラシスタジオを閉じる (Esc)',
  'Shape & Bristles': '先端・剛毛',
  'Stroke & Taper': 'ストローク・入り抜き',
  'Texture & Grain': '紙質・グレイン',
  'Dual Brush': 'デュアルブラシ',
  'Impasto & Wet': '厚塗り・水彩境界',
  'Sensor Matrix': '筆圧・ダイナミクス',
  'About & Presets': '概要・プリセット',
  'Save New': '新規保存',
  'Save New Preset': '新規プリセットとして保存',
  'Reset All Brush Settings': 'すべてのブラシ設定をリセット',

  // Scratchpad
  'Sumi Ink': '墨インク',
  'Prussian Blue': 'プルシアンブルー',
  'Vermilion Red': 'バーミリオン',
  'Cadmium Yellow': 'カドミウムイエロー',
  'Ultramarine Violet': 'ウルトラマリンバイオレット',
  'Paper White Surface': '白紙サーフェス',
  'Mid-Grey Surface': 'グレーサーフェス',
  'Dark Studio Surface': 'ダークサーフェス',
  'Scratchpad Surface': '試し描きサーフェス',
  Grey: 'グレー',
  'Test ink: {label}': '試し描きインク: {label}',
  'Use active foreground color': '現在の描画色を使用',
  'Active foreground ink ({color})': '現在の描画色 ({color})',
  'Clear Scratchpad': '試し描きをクリア',
  'Wash dirty pigment off bristles': '筆に付いた混色絵具を洗う',
  Clean: '筆を洗う',
  '{surface} — Draw & overlap strokes': '{surface} — 線を描いて重ね塗りをテスト',
  '{pct}% spc': '間隔 {pct}%',
  '{pct}% load': '絵具量 {pct}%',

  // Primary Tabs — Shape & Bristles
  'Engine & Tip Profile': 'エンジン・ブラシ先端',
  'Render Mode': '描画モード',
  Stamp: 'スタンプ',
  'Bristle Ribbon': '剛毛リボン',
  'Bristle Hybrid': '剛毛ハイブリッド',
  'Primary Tip Shape': 'メインブラシ先端',
  'Upload Tip': '先端を読み込み',
  'Use Rake Tip': 'レーキ先端を使用',
  'Multi-Tip Atlas': 'マルチ先端リスト',
  'Combine up to 16 sequential or random tip shapes':
    '最大16個の先端形状を順番またはランダムに組み合わせて描画します',
  '{count} tips': '{count}個',
  'Add Tip': '先端を追加',
  'Sub-Tip Order': '先端の適用順',
  Sequential: '順番',
  'Remove sub-tip {n}': '先端 {n} を削除',
  'Bristle Architecture': '剛毛構造',
  '{count} strands': '{count}本',
  'Brush Tip Profile': '筆先の形状',
  Round: '丸筆',
  Flat: 'フラット',
  Filbert: 'フィルバート',
  Rake: 'レーキ',
  'Bristle Count': '毛束の本数',
  'Bristle Clumping': '毛先のまとまり',
  Stiffness: '毛のコシ（硬さ）',
  'Pressure / Tilt Splay': '筆圧・傾きによる広がり',
  'Strand Irregularity': '毛先のばらつき',
  'Tip Geometry & Orientation': '先端形状・向き',
  'Thickness (Aspect)': '厚さ（縦横比）',
  'Thickness Axis': '厚さの向き',
  'Tip Angle': '先端角度',
  Tip: '先端',
  '{label} active': '{label}（有効）',
  'Angle Dynamics': '向きの影響元',
  'This brush rotates': 'ブラシカーソルを回転',
  'Rotate the brush cursor preview to track brush direction':
    '描画方向に合わせてブラシカーソルを回転表示します',
  'Rotate the brush cursor silhouette as you move to track brush direction':
    'ブラシの進行方向に合わせてカーソル輪郭を回転表示します',
  'Flip Horizontal': '左右反転',
  'Flip Vertical': '上下反転',
  'Flip H': '左右反転',
  'Flip V': '上下反転',
  'Blend Tips': '先端の合成方法',

  // Primary Tabs — Stroke & Taper
  'Stroke Path & Smoothing': 'ストローク・手ブレ補正',
  'Gap (Spacing)': '間隔',
  'Brush Density': 'ブラシ濃度',
  'Adjust by Gap': '間隔によって濃度を調整',
  'Streamline / Stabilization': '手ブレ補正',
  'Post-Correction': '後補正',
  'Sharp Angles': '角を尖らせる',
  'Preserve crisp corners instead of rounding':
    '急な折り返しを丸めず鋭い角として維持します',
  'Bezier Smoothing': 'ベジェ曲線補正',
  'Anti-Aliasing': 'アンチエイリアス',
  'Anti-aliasing': 'アンチエイリアス',
  'Anti-Alias': 'アンチエイリアス',
  Weak: '弱',
  Med: '中',
  Strong: '強',
  'Taper In & Taper Out': '入り抜き',
  'Enable Taper In': '入りを有効にする',
  'Taper In Length': '入りの長さ',
  'Start Sharpness': '入りの鋭さ',
  'Enable Taper Out': '抜きを有効にする',
  'Taper Out Length': '抜きの長さ',
  'End Sharpness': '抜きの鋭さ',
  'Taper In': '入り',
  'Taper Out': '抜き',
  'Taper Length': '入り抜きの長さ',
  'Affect Size': 'ブラシサイズに影響',
  'Affect Density / Opacity': '濃度・不透明度に影響',
  'Affect Paint Load (Dry Tail)': '絵具量（かすれ）に影響',
  'Spraying Effect': '散布効果',
  'Particle Size': '粒子サイズ',
  'Spray Density': '粒子密度',
  Spray: '散布',

  // Primary Tabs — Texture & Grain
  'Surface Texture Library': '紙質ライブラリ',
  '512 × 512 seamless grain': '512×512 シームレス紙質',
  '1024 × 1024 seamless grain': '1024×1024 シームレス紙質',
  'Upload PNG': 'PNGを読み込み',
  'Grain & Paper Physics': '紙質・グレイン設定',
  'Grain Depth / Intensity': '紙質濃度',
  'Texture Scale': '拡大率',
  'Texture Mode': '紙質の適用方法',
  'Texture Blend Mode': '紙質合成モード',
  'Spatial Grain Mapping': '紙質の座標マッピング',
  Fixed: 'キャンバス固定',
  'Dry-Brush Valley Cutoff': 'ドライブラシ凹みカット',
  'Valley Penetration Curve': '紙の凹みへの浸透カーブ',
  'Invert Texture': '紙質を反転',

  // Primary Tabs — Dual Brush
  'Dual Brush Compositing': 'デュアルブラシ合成',
  'Modulate primary tip with a secondary tip shape':
    'メインブラシに2つ目の先端形状を組み合わせて質感を加えます',
  'Enable Dual Brush': 'デュアルブラシを有効にする',
  'Composite Blend Mode': '合成モード',
  'Dual Tip': 'サブ先端形状',
  'Import PNG/WebP': 'PNG/WebPを読み込み',
  'Dual Scale': 'サブブラシ倍率',
  'Dual Spacing': 'サブブラシ間隔',
  'Dual Scatter': 'サブブラシ散布',
  'Dual Angle': 'サブブラシ角度',
  'Secondary Dual Grain': 'サブ紙質テクスチャ',
  'Dual Grain Depth': 'サブ紙質濃度',

  // Secondary Tabs — Natural Paint & Mixing
  'Natural Paint Engine': 'リアル画材エンジン',
  'Per-bristle pigment mixing, load capacity & dry-brush':
    '毛束ごとの顔料混色、絵具の含み量、ドライブラシ表現を制御します',
  'Enable Natural Paint & Wet Mixing': 'リアル画材・ウェット混色を有効にする',
  'Mixing Mode': '混色モード',
  'Pigment & Reservoir Physics': '顔料・絵具量シミュレーション',
  'Paint Load': '絵具量',
  'Wetness / Pickup': '濡れ・色拾い',
  'Depletion Rate': '絵具の減りやすさ',
  Viscosity: '絵具の粘度',
  'Charge per Pressure': '筆圧による補充量',
  'Per-Bristle Spatial Mixing': '毛束ごとの空間混色',
  'Each bristle picks up & drags local canvas color streaks':
    '各毛先がキャンバス上の色を拾い、リアルな多色ストロークを引き延ばします',
  'Auto-Clean After Stroke': 'ストロークごとに筆を洗う',
  'Off keeps picked-up pigment on bristles across strokes':
    'オフにすると前のストロークで拾った絵具を次の筆運びへ引き継ぎます',
  'Optical Blend Blur': '光学ぼかし混色',
  'Isotropic smoothing on picked-up canvas color':
    '拾い上げたキャンバス色を滑らかに均一化します',
  'Optical Blur': '光学ぼかし',
  'Blur Strength': 'ぼかし強度',
  'Blending & Mixing': '色混ぜ・混色',
  'Color Mixing': '色混ぜ',
  'Amount of Paint': '絵具量',
  'Density of Paint': '絵具濃度',
  'Color Stretch': '色延び',

  // Secondary Tabs — Impasto & Wet Edge
  '3D Impasto Relief': '3D厚塗りレリーフ',
  'Real-time paint heightmap with directional lighting & sheen':
    '絵具の厚み（ハイトマップ）に指向性ライトと光沢をリアルタイム適用します',
  'Enable 3D Impasto Relief': '3D厚塗りレリーフを有効にする',
  'Impasto Depth': '厚塗りの深さ',
  'Bristle Groove Relief': '筆跡溝の凹凸',
  'Edge Ridge Buildup': 'エッジの盛り上がり',
  'Gloss / Oil Sheen': '油彩光沢（ツヤ）',
  'Relief Lighting Contrast': '立体ライティング強度',
  'Watercolor Wet Edge & Granulation': '水彩境界・分離（グラニュレーション）',
  'Watercolor Edge': '水彩境界',
  'Edge Width': '境界の幅',
  'Wet Edge Strength': '水彩境界の強さ',
  'Wet Edge Radius': '水彩境界の半径',
  'Paper-Valley Granulation': '紙目への顔料沈殿',

  // Secondary Tabs — Dynamics & Sensor Matrix
  'Sensor-to-Property Matrix': '影響元センサー設定',
  'Flow / Density': 'インク量 / 濃度',
  'Bristle Splay': '毛先の広がり',
  'Grain Depth': '紙質濃度',
  Scatter: '散布',
  'Stylus Pressure': '筆圧',
  'Tilt Altitude': '傾き（角度）',
  'Tilt Azimuth': '傾き（方位）',
  'Stroke Velocity': '速度',
  'Stroke Distance': '距離',
  'Random Variance': 'ランダム',
  'Minimum at Zero Pressure': '筆圧ゼロ時の最小値',
  'Response Curve': '応答カーブ',
  'Stamp & Color Jitter': 'スタンプ・色変化ジッター',
  'Size Jitter': 'サイズジッター',
  'Angle Jitter': '角度ジッター',
  'Roundness Jitter': '真円率ジッター',
  'Flow Jitter': 'インク量ジッター',
  'Scatter Both Axes': '両軸に散布',
  'Color Jitter': '色変化',
  'Enable Color Dynamics': '色変化を有効にする',
  'Hue Jitter': '色相の変化',
  'Saturation Jitter': '彩度の変化',
  'Lightness Jitter': '明度の変化',
  'Temperature Jitter': '色温度の変化',
  'FG / BG Mix': '描画色・背景色ミックス',
  'FG/BG': '描画/背景',

  // Secondary Tabs — About & Presets
  'Brush Identity': 'ブラシ情報',
  'Brush Name': 'ブラシ名',
  Category: 'カテゴリー',
  Description: '説明',
  "Describe this brush's physical feel, bristle setup, or surface interaction...":
    'このブラシの描き味、毛先構成、紙との相性などを記入...',
  'Preset & File Actions': 'プリセット・ファイル操作',

  // Image/Brush Format Errors
  'Failed to read image file.': '画像ファイルの読み込みに失敗しました。',
  'Unsupported or corrupted image file.': '非対応または破損した画像ファイルです。',
  'Ink Studio Brush': 'Ink Studio ブラシ',
  'Save Brush As': 'ブラシに名前を付けて保存',
  'Invalid .inkb file: file is empty.': '無効な .inkb ファイルです: ファイルが空です。',
  'Invalid .inkb file: exceeds 25 MB safety limit.':
    '無効な .inkb ファイルです: 上限サイズ（25 MB）を超えています。',
  'Invalid .inkb file: unrecognized format header.':
    '無効な .inkb ファイルです: ファイル形式ヘッダーが認識できません。',
  'Invalid .inkb file: corrupted archive.':
    '無効な .inkb ファイルです: アーカイブデータが破損しています。',
  'Invalid .inkb file: missing or oversized brush.json.':
    '無効な .inkb ファイルです: brush.json が見つからないかサイズ超過です。',
  'Invalid .inkb file: payload too large.':
    '無効な .inkb ファイルです: データサイズが大きすぎます。',
  'Invalid .inkb file: malformed JSON payload.':
    '無効な .inkb ファイルです: JSON データの形式が不正です。',
  'Invalid .inkb file: root must be an object.':
    '無効な .inkb ファイルです: ルート要素はオブジェクトである必要があります。',
  'Unsupported .inkb brush version: {version}':
    '非対応の .inkb ブラシバージョンです: {version}',
  'Invalid .inkb file: missing brush definition.':
    '無効な .inkb ファイルです: ブラシ定義が見つかりません。',

  // ===========================================================================
  // 11. Tool Options Bar & Tool Property Inspector (All Tools)
  // ===========================================================================
  'Contextual Tool Options': 'ツールオプションバー',
  'Hide Tool Options Bar': 'ツールオプションバーを非表示',
  'Hide Tool Options Bar (Window → Tool Options Bar)':
    'ツールオプションバーを非表示（ウィンドウ → ツールオプションバー）',
  'Active Brush: {name} — Click to switch preset':
    '使用中のブラシ: {name} — クリックでプリセット切替',
  'Close brush picker': 'ブラシピッカーを閉じる',
  'Brush Blend Mode': '合成モード',
  Studio: 'スタジオ',
  Stab: '補正',
  Stabilization: '手ブレ補正',
  'Steadies the line while you draw. 0 turns it off, except in Pull-String mode (status bar).':
    '描画中の線のブレを補正します。0でオフになります(ステータスバーの糸引き補正モードを除く)。',
  Stroke: 'ストローク',
  'Brush Tip': 'ブラシ先端',
  'Texture & Spray': '紙質・散布効果',
  'Dynamics & Jitter': '筆圧・ジッター',
  'Pen Pressure': '筆圧',
  Pressure: '筆圧',
  'Toggle Stylus Pressure Sensitivity': '筆圧検知のオン／オフ',
  'Toggle Bézier Stroke Smoothing': 'ベジェ曲線補正のオン／オフ',
  Curve: '補正',
  'Min Width': '最小幅',
  'Pressure Curve': '筆圧カーブ',
  'Stylus Tilt': 'ペンの傾き',
  'Pen Tilt': 'ペンの傾き',
  Tilt: '傾き',
  'Barrel Twist': 'バレル回転',
  Twist: '回転',
  'Direction of Line': '線の向き',
  'Initial Direction': '描き始めの向き',
  'Direction + Random': '線の向き＋ランダム',
  Alternate: '交互',
  'Velocity Dynamics': '速度ダイナミクス',
  'Subtract (Valley Fill)': '減算（凹み塗り）',
  'Texture Density': '紙質濃度',
  Gap: '間隔',

  // Blend modes (extra labels in ToolOptionsBar arrays)
  Behind: '背景',
  'Compare Density': '濃度比較',
  Multiply: '乗算',
  Darken: '比較（暗）',
  'Color Burn': '焼き込みカラー',
  'Linear Burn': '焼き込み（リニア）',
  Lighten: '比較（明）',
  Screen: 'スクリーン',
  'Add (Glow)': '加算（発光）',
  'Color Dodge': '覆い焼きカラー',
  Overlay: 'オーバーレイ',
  'Soft Light': 'ソフトライト',
  'Hard Light': 'ハードライト',
  'Vivid Light': 'ビビッドライト',
  Difference: '差の絶対値',

  // Fill Tool
  'Fill Method': '塗りつぶし方法',
  'Bucket Fill': '塗りつぶし',
  'Smart Line Fill': '線画スマート塗り',
  'All Visible': '他レイヤーを参照',
  'Refer All Layers': '他レイヤーを参照',
  'Active Layer': '編集レイヤーのみ参照',
  'Reference Layer': '参照レイヤー',
  'Enclose and Fill': '囲って塗る',
  'Enclose & Fill': '囲って塗る',
  'Paint Unfilled Area': '塗り残し部分に塗る',
  'Paint Unfilled': '塗り残し塗り',
  'Lasso Fill': '投げなわ塗り',
  'Lasso Erase': '投げなわ消去',
  'Draw a lasso around complex line art to fill all closed areas inside without affecting the background':
    '複雑な線画を投げなわで囲み、背景を塗らずに閉じた内側領域を一括で塗りつぶします',
  'Brush over outlines to fill only tiny enclosed unfilled corners and crevices':
    '線画の上をなぞって、細かい角や隙間の塗り残し部分だけを塗りつぶします',
  'Draw a freehand shape to fill directly':
    'フリーハンドで囲んだ範囲をそのまま塗りつぶします',
  'Draw a freehand shape to erase directly inside the enclosed area':
    'フリーハンドで囲んだ範囲の内側をそのまま消去します',
  'Draw a freehand lasso to erase inside the enclosed area':
    'フリーハンドの投げなわで囲んだ範囲の内側を消去します',
  'Transparent (Erase)': '透明色（消去）',
  'Draw a closed shape on canvas to fill. Press Esc to cancel.':
    'キャンバス上に閉じた形を描くと塗りつぶします。Esc でキャンセル。',
  'Draw a closed shape on canvas to erase. Press Esc to cancel.':
    'キャンバス上に閉じた形を描くと消去します。Esc でキャンセル。',
  'Refer Source': '参照先',
  Reference: '参照',
  'Target Area': '塗り対象',
  'All Enclosed': '閉領域すべて',
  'Unfilled Only': '塗り残しのみ',
  'Area Scaling': '領域拡縮',
  Tol: '許容',
  'Lasso around line art (e.g. hair strands) to fill all closed areas inside without affecting the background. Press Esc to cancel.':
    '髪の毛などの線画を囲むと、背景に影響せず閉じた内側だけを一括で塗れます。Esc でキャンセル。',
  'Brush over outlines and tight corners to fill only tiny enclosed unfilled pixels. Press [ / ] to resize, Esc to cancel.':
    '線の際や細かい角をなぞると、小さな塗り残しだけを埋めます。[ / ] でサイズ変更、Esc でキャンセル。',

  // Easy Fill Brush
  'Easy Fill Brush': 'かんたん塗りブラシ',
  Hatching: 'ハッチング',
  'Ignore Hatching': 'ハッチングを無視',
  'Brush over lineart to fill every area the stroke crosses': '線画の上をなぞり、通った領域をすべて塗りつぶします',
  'Hatching and texture lines up to this wide do not stop the fill. 0 turns it off':
    'この幅までのハッチングや質感の線では塗りが止まりません。0 でオフ',
  'Brush across the areas you want to fill. Each one is filled up to its outline when you release. Press [ / ] to resize, Esc to cancel.':
    '塗りたい領域をなぞってください。離すと、それぞれが輪郭線まで塗りつぶされます。[ / ] でサイズ変更、Esc でキャンセル。',

  // Selection Tools
  Rect: '長方形',
  Lasso: '投げなわ',
  Wand: '自動選択',
  Erase: '消去',
  'Selection Mode': '選択モード',
  'New selection': '新規選択',
  'Add to selection': '選択範囲を追加',
  'Subtract from selection': '選択範囲から削除',
  'Intersect with selection': '現在の選択範囲との共通部分',
  Contiguous: '隣接ピクセル',
  'Wand Refer Mode': '自動選択の参照元',
  Ref: '参照',
  'Cut Selection (Ctrl+X)': '選択範囲を切り取り (Ctrl+X)',
  'Copy Selection (Ctrl+C)': '選択範囲をコピー (Ctrl+C)',
  'Paste to New Layer (Ctrl+V)': '新規レイヤーに貼り付け (Ctrl+V)',
  'Move Selected Section to New Layer (Ctrl+Shift+J)':
    '選択範囲を新規レイヤーへ移動 (Ctrl+Shift+J)',
  'Move to New Layer': '新規レイヤーへ移動',
  'Delete Selected Section (Del)': '選択範囲内を消去 (Del)',
  'Delete Outside Selected Section': '選択範囲外を消去',
  'Delete Outside': '選択範囲外を削除',
  'Invert Selection': '選択範囲を反転',
  'Transform Selection (Ctrl+T)': '選択範囲を変形 (Ctrl+T)',
  'Deselect (Ctrl+D)': '選択を解除 (Ctrl+D)',

  // Gradient Tool
  'Gradient Type': 'グラデーション種類',
  Mesh: 'メッシュ',
  'Use FG / BG': '描画色・背景色を使用',
  'Stops ({count})': 'カラーノード（{count}）',
  '+ Add': '+ 追加',
  'Stop {n} Position': 'ノード {n} の位置',
  'Position: {pct}%': '位置: {pct}%',
  'Stop {n} Opacity': 'ノード {n} の不透明度',
  'Stop Opacity %': 'ノードの不透明度 (%)',
  'Remove Stop': 'ノードを削除',
  Repeat: '繰り返し',
  'Gradient Repeat': '繰り返し方法',
  Clamp: '繰り返さない',
  Reflect: '折り返し',
  Mirror: '折り返し',
  Reverse: '反転',
  'Gradient Blend Mode': '合成モード',
  Dither: 'ディザリング',
  Columns: '列数',
  Rows: '行数',
  'Rotate Mesh': 'メッシュを回転',
  'Vertices ({selected}/{total})': '頂点（{selected}/{total}）',
  'Shift+Click or drag box to multi-select vertices':
    'Shift+クリックまたはドラッグ囲みで複数頂点を選択できます',
  'Node #{n}': '頂点 #{n}',
  '{count} Nodes': '{count}個の頂点',
  '{count} Nodes (Mixed)': '{count}個の頂点（混在）',
  'Use FG': '描画色',
  'Apply current foreground color to selected vertices':
    '選択中の頂点に現在の描画色を適用します',
  'Node Opacity': '頂点の不透明度',
  'Nodes Opacity': '選択頂点の不透明度',
  'Create Mesh': 'メッシュを作成',
  'Reset Mesh': 'メッシュをリセット',
  'Apply (Enter)': '確定 (Enter)',
  'Cancel (Esc)': 'キャンセル (Esc)',

  // Retouch Tool
  'Retouch Mode': 'レタッチモード',
  Smudge: '指先',
  Blur: 'ぼかし',
  Dodge: '覆い焼き',
  Burn: '焼き込み',
  'Clone Stamp': 'コピースタンプ',
  Exposure: '露光量',
  'Finger Painting': '指先ペイント',
  Range: '範囲',
  'Tonal Range': '階調範囲',
  Shadows: 'シャドウ',
  Mid: '中間調',
  'Protect Tones': '色調を保護',
  'Click Canvas to Set Origin...': 'キャンバスをクリックしてコピー元を指定...',
  'Pick Source (Alt+Click)': 'コピー元を指定 (Alt+クリック)',
  'Origin: {x}, {y}': 'コピー元: {x}, {y}',
  'No source set': 'コピー元未設定',
  Aligned: '位置合わせ',
  Sample: '参照',

  // Pen Tool (Vector / Bézier)
  'Bézier Pen': 'ベジェ曲線ペン',
  'Pen Mode': 'ペンモード',
  Draw: '描画',
  'Edit Nodes': '制御点編集',
  'Stroke Width': '線幅',
  'Stroke Path': 'パスに線を描画',
  'Fill Closed Path': '閉じたパスを塗る',
  'Fill Color Source': '塗りつぶし色',
  Primary: '描画色',
  Sub: 'サブ',
  'Rubber Band': 'ラバーバンド表示',
  'Path: {count} anchor': 'パス: 制御点 {count}個',
  'Path: {count} anchors': 'パス: 制御点 {count}個',
  'Path: {count} anchor (Closed)': 'パス: 制御点 {count}個（閉パス）',
  'Path: {count} anchors (Closed)': 'パス: 制御点 {count}個（閉パス）',
  'Open Path': 'パスを開く',
  'Close Path': 'パスを閉じる',
  'Smooth / Corner': '滑らか／角切替',
  'Delete Node': '制御点を削除',
  'Commit (Enter)': '確定 (Enter)',
  'Click: corner · Drag: handles · Alt+Drag: break · Ctrl: edit nodes · Click curve in Edit: split':
    'クリック: 角点 · ドラッグ: ハンドル · Alt+ドラッグ: 片側折り返し · Ctrl: 点編集 · 編集中に曲線クリック: 分割',

  // Shape Tool
  'Geometric Shape': '図形',
  'Shape Type': '図形の種類',
  Rectangle: '長方形',
  'Rounded Rect': '角丸長方形',
  Rounded: '角丸',
  Ellipse: '楕円',
  Triangle: '三角形',
  Polygon: '多角形',
  Star: '星形',
  Line: '直線',
  Arrow: '矢印',
  'Shape Style': '描画スタイル',
  Both: '線と塗り',
  'Fill Color': '塗りの色',
  'Shape Fill Color': '図形の塗り色',
  'Corner Radius': '角の丸み',
  Points: '頂点数',
  Sides: '角数',
  'Inner Ratio': '内側の比率',
  'Dashed Line': '破線',
  'Dash Length': '破線の長さ',
  'Dash Gap': '破線の間隔',
  Cap: '線端',
  Corner: '角の形状',
  'Constrain (Shift)': '縦横比／角度固定 (Shift)',
  'Lock 1:1 aspect ratio or 15° angle increments (or hold Shift while dragging)':
    '1:1の縦横比や15°刻みに固定します（ドラッグ中にShiftキーでも有効）',
  'From Center (Alt)': '中心から描画 (Alt)',
  'Draw symmetrically from center (or hold Alt while dragging)':
    '中心から対称に描画します（ドラッグ中にAltキーでも有効）',

  // Liquify Tool
  'Liquify Mode': 'ゆがみモード',
  Push: '押し出し',
  Expand: '膨張',
  Pinch: '収縮',
  'Push Left': '左へ押し出し',
  'Push Right': '右へ押し出し',
  'Twirl CW': '時計回りに回転',
  'Twirl CCW': '反時計回りに回転',
  Reconstruct: '復元',
  'Multi-layer': '複数レイヤー参照',
  'Multi-Layer': '複数レイヤー',
  'Apply Liquify simultaneously to all visible unlocked layers (or multi-selected layers / active folder)':
    '表示中でロックされていない全レイヤー（または複数選択レイヤー／選択フォルダー）にゆがみを同時適用します',

  // Text Tool
  'Plain White': '標準の白',
  'Reset to plain white text without outline':
    'フチなしの白テキストにリセット',
  Font: 'フォント',
  'Font Family': 'フォント',
  'Text Orientation': '文字の向き',
  'Toggle Horizontal / Vertical Writing Mode': '横書き／縦書きを切り替え',
  Horiz: '横書',
  Vert: '縦書',
  'Bold (Ctrl+B)': '太字 (Ctrl+B)',
  'Italic (Ctrl+I)': '斜体 (Ctrl+I)',
  'Underline (Ctrl+U)': '下線 (Ctrl+U)',
  'Align left': '左揃え',
  'Align center': '中央揃え',
  'Align right': '右揃え',
  'Font Size': 'フォントサイズ',
  'Line Height': '行間',
  'Letter Spacing': '字間',
  'Text Color': '文字色',
  'Text Color ({color})': '文字色 ({color})',
  'Custom Text Color': 'カスタム文字色',
  'Copy current brush color': '現在の描画色を取得',
  Outline: 'フチ取り',
  'Outline Width': '縁取りの幅',
  'Outline Color': 'フチの色',
  'Outline Color ({color})': '縁取りの色 ({color})',
  '• Click canvas to type, or drag to create a wrapped text box':
    '• キャンバスをクリックして入力、またはドラッグで折り返しボックスを作成',
  '• Click existing text to re-edit non-destructively':
    '• 既存のテキストをクリックすると非破壊で再編集できます',
  '• Latest typography settings save automatically':
    '• 最新の文字設定は自動的に保存されます',

  // Transform, Object, Frame, Balloon, Vector Edit, 3D & Misc Tools
  'Transform & Warp': '変形・ワープ',
  'Free Transform': '自由変形',
  Free: 'フリー',
  Perspective: 'パース',
  'Puppet Warp': 'パペットワープ',
  'Cage Transform': 'ケージ変形',
  'Start Free Transform (Ctrl+T)': '自由変形を開始 (Ctrl+T)',
  'Shift: keep aspect · Enter: apply · Esc: cancel':
    'Shift: 縦横比維持 · Enter: 確定 · Esc: キャンセル',
  'Use the floating transform bar on the canvas to switch between {free}, {perspective}, {mesh}, {puppet}, and {cage}.':
    'キャンバス上のフローティング変形バーで、{free}・{perspective}・{mesh}・{puppet}・{cage}を切り替えられます。',
  'Puppet Warp Tips': 'パペットワープのヒント',
  '• Click artwork to place 5–6 joint pins':
    '• アートワークをクリックして5〜6箇所に関節ピンを配置',
  '• Drag pins to bend arms, head, or folds':
    '• ピンをドラッグして腕や頭、服のシワを自然に曲げる',
  '• Drag ring handle or Alt+Drag to tilt/rotate':
    '• リングハンドルをドラッグ、または Alt+ドラッグで回転・傾け',
  '• Right-click or Delete removes a pin':
    '• 右クリックまたは Delete キーでピンを削除',
  'Cage Transform Tips': 'ケージ変形のヒント',
  '• Drag vertices or edges to warp smoothly':
    '• 頂点や辺をドラッグして滑らかに変形',
  '• Switch to Edit Cage to add/shape points':
    '• ケージ編集に切り替えて制御点を追加・整形',
  '• Click Redraw to outline a specific region':
    '• 再描画をクリックして特定の領域を囲み直す',
  'Apply: Enter': '確定: Enter',
  'Cancel: Esc': 'キャンセル: Esc',

  'Object Tool': 'オブジェクトツール',
  Object: 'オブジェクト',
  'Click any non-destructive Text layer on the canvas to reopen its editor without quality loss.':
    'キャンバス上のテキストレイヤーをクリックすると、画質を損なわずエディターを再編集できます。',

  'Frame Border Folder': 'コマ枠フォルダー',
  'Frame Mode': 'コマ枠モード',
  Divide: 'コマ枠分割',
  'Divide Method': '分割方法',
  'Divide Frame Border (Same Folder)': 'コマ枠を分割（同一フォルダー）',
  'Divide Frame Folder (2 Folders)': 'コマ枠フォルダーを分割（2フォルダー）',
  'Hold Shift to keep the dividing line straight (15° steps).':
    'Shiftキーを押すと、分割線の角度を15°単位で固定できます。',
  'Border Width': '枠線の幅',
  'Vert Gutter': '縦の間隔',
  'Horiz Gutter': '横の間隔',
  'Frame Background': 'コマの背景',
  'Move Panel Corner': 'コマの角を移動',
  'Move Panel Edge': 'コマの辺を移動',
  'Move Panel': 'コマを移動',
  'Extend Panel': 'コマを広げる',
  'Change Panel Style': 'コマのスタイルを変更',
  'Delete Panel': 'コマを削除',
  'A frame folder needs at least one panel. Delete the folder instead.':
    'コマ枠フォルダーには1つ以上のコマが必要です。フォルダーを削除してください。',
  'Border Color': '枠線の色',
  'Panel Fill': 'コマの塗り',
  'Click a panel to select it. Drag its edges, corners or inside; click a yellow triangle to extend it to the next panel or the page edge.':
    'コマをクリックして選択します。辺・角・内側をドラッグして編集し、黄色の三角をクリックすると隣のコマまたはページ端まで広げます。',
  Empty: '項目なし',

  Border: '枠線',

  '3D Tool Mode': '3D操作モード',
  '3D Stage': '3Dステージ',
  'Camera Orbit': 'カメラ回転',
  'Camera Pan': 'カメラ移動',
  'Model Move': 'モデル移動',
  'Model Rotate': 'モデル回転',
  'Model Scale': 'モデル拡大縮小',
  'Toggle Gizmo Coordinate Space': 'ギズモ座標系を切り替え',
  World: 'ワールド',
  Local: 'ローカル',
  '3D Shading': '3Dシェーディング',
  Shaded: 'シェーディング',
  Toon: 'トゥーン',
  Wireframe: 'ワイヤーフレーム',
  Silhouette: 'シルエット',
  'Directional Light': '平行光源',
  FOV: '画角 (FOV)',
  Snap: 'スナップ',
  Grid: 'グリッド',

  'Click or drag on canvas to sample color · Hold Alt with any brush for temporary eyedropper':
    'キャンバスをクリック／ドラッグして色を取得 · ブラシ使用中に Alt 長押しで一時スポイト',
  'Click or drag directly on the canvas.':
    'キャンバス上を直接クリックまたはドラッグして操作します。',
  'Flip View H': '表示を左右反転',
  'Flip View V': '表示を上下反転',
  'Reset Angle': '角度をリセット',
  Rotate: '回転',
  'Fill Paper': '用紙で塗りつぶし',
  Single: '単一',
  Visible: '表示全体',
  Smart: 'スマート',
  In: '入り',
  Out: '抜き',
  'In & Out': '入り抜き',
  Lead: '先頭',
  Track: '追従',

  // Per-pen pressure sensitivity customization
  'Reset Curve': 'カーブをリセット',
  'Copied pressure settings': '筆圧設定をコピーしました',
  'Pasted pressure settings': '筆圧設定をペーストしました',
  'Pressure settings reset to pen default': '筆圧設定をペンの初期値にリセットしました',
  'Copy pressure settings from this pen': 'このペンの筆圧設定をコピー',
  'Paste pressure settings onto this pen': 'このペンに筆圧設定をペースト',
  'Reset pressure settings to this pen default': 'このペンの筆圧設定を初期値にリセット',
  Sensitivity: '筆圧感度',
  'Adjust how lightly or firmly you need to press with this pen':
    'このペンで必要な筆圧の強さ（軽め・重め）を調整します',
  Firmer: '硬め',
  Lighter: '軽め',
  'Min Size': '最小サイズ',
  'Opacity by Pressure': '筆圧で不透明度を変化',
  'Min Opacity': '最小不透明度',
  'Flow by Pressure': '筆圧でインク濃度を変化',
  'Min Flow': '最小インク濃度',
  'Start Threshold': '開始しきい値',
  'Ignore ultra-light stylus touches below this pressure threshold':
    'このしきい値未満のごく弱い筆圧を無視します',
  'Max Pressure': '最大筆圧',
  'Reach full 100% output at this input pressure (lower = easier to reach max size)':
    'この入力筆圧で出力100%に到達します（低いほど軽い力で最大サイズになります）',
  'Pressure Smoothing': '筆圧スムージング',
  'Smooth out pen pressure jitter (0% = raw instantaneous response)':
    '筆圧の細かなブレを滑らかにします（0%＝生の即時反応）',
  'Bypass Global Curve': '共通カーブを無視',
  'Use only this pen pressure curve and ignore the global tablet curve in Settings':
    '環境設定の共通筆圧カーブを無視し、このペン独自の筆圧カーブのみを使用します',
  'Pen Pressure Curve': 'ペン別筆圧カーブ',
  'Enable Pen Pressure': '筆圧を有効にする',
  'Draw on the scratchpad to monitor live input':
    '試し描きパッドに描くと入力筆圧をリアルタイム表示します',
  'Pressure Targets': '筆圧の影響先',
  'Input Range & Smoothing': '入力範囲とスムージング',
  'Open Pressure tab in Brush Studio': 'ブラシスタジオの筆圧タブを開く',
  'Pen Pressure Sensitivity Settings': 'ペン別筆圧感度の設定',
  'Customize Pressure Sensitivity for {name}': '{name} の筆圧感度をカスタマイズ',
  '{name} — Pressure': '{name} — 筆圧',
  'Pressure Sensitivity...': '筆圧感度の設定...',
  'Applies globally to all pens. Each pen can also customize its own pressure curve, sensitivity, input range, smoothing, or bypass this global curve in Tool Properties or Brush Studio.':
    'すべてのペンに共通で適用されます。各ペンごとにツールプロパティやブラシスタジオで独自の筆圧カーブ・感度・入力範囲・スムージングを設定したり、共通カーブを無視することもできます。',

  // Contextual homonym disambiguations
  'brushName::Feather': '羽根',
  'bristleTip::Flat': '平筆',
  'gradientPreset::Chrome': 'クローム',
  'gradientPreset::Sky': '青空',
  'gradientPreset::Sunset': '夕焼け',
  'fillOption::Empty': '塗りなし',

  // Default brush deletion & restoration
  'Default brush': 'デフォルトブラシ',
  'Delete {name}': '{name} を削除',
  'Are you sure you want to delete default brush "{name}"?':
    'デフォルトブラシ「{name}」を削除してもよろしいですか？',
  'You can restore deleted default brushes anytime from the Sub Tool panel.':
    '削除したデフォルトブラシはサブツールパネルからいつでも復元できます。',
  'Deleted brush "{name}"': 'ブラシ「{name}」を削除しました',
  'Restore Default Brushes': 'デフォルトブラシを復元',
  'Restore Default Brushes ({count} deleted)': 'デフォルトブラシを復元（{count}件削除済み）',
  'Restore all {count} deleted default brushes?':
    '削除された {count} 個のデフォルトブラシをすべて復元しますか？',
  'Your custom brushes and groups will not be affected.':
    'カスタムブラシやグループには影響しません。',
  'Restored default brushes': 'デフォルトブラシを復元しました',
  'No brushes available. Import (.inkb / .sut / .sutg), click New, or restore default brushes.':
    '利用可能なブラシがありません。インポート（.inkb / .sut / .sutg）、新規作成、またはデフォルトブラシを復元してください。',
  // Liquify targets & Brush Studio tip library
  'Liquify Target Layers': 'ゆがみの対象レイヤー',
  'Which layers Liquify warps': 'ゆがみをかけるレイヤー',
  'Current Layer': '現在のレイヤー',
  'Selected Layers': '選択中のレイヤー',
  'All Visible Layers': '表示中のすべてのレイヤー',
  'Target Layers': '対象レイヤー',
  'Select an unlocked, visible raster layer to use Liquify': 'ゆがみを使うには、ロックされていない表示中のラスターレイヤーを選択してください',
  'Select one or more unlocked, visible raster layers to use Liquify': 'ゆがみを使うには、ロックされていない表示中のラスターレイヤーを1つ以上選択してください',
  'Liquify needs the graphics card (Metal).': 'ゆがみにはグラフィックカード（Metal）が必要です。',
  'Liquify needs the graphics card (DirectX 12). It is not available in CPU Compatibility Mode.': 'ゆがみにはグラフィックカード（DirectX 12）が必要です。CPU互換モードでは使用できません。',
  'Liquify needs the graphics card (Vulkan). It is not available in CPU Compatibility Mode.': 'ゆがみにはグラフィックカード（Vulkan）が必要です。CPU互換モードでは使用できません。',
  'Splatter': '飛沫',
  'Bristle': '毛筆',
  'Dots': 'ドット',
  'Sampled': 'サンプル',
  'Delete tip {name}': '先端「{name}」を削除',
  'Rename tip {name}': '先端「{name}」の名前を変更',
  'selection::Expand': '拡張',
  'selection::Contract': '縮小',
  'Import an image as a tip': '画像を先端として読み込む',
  'Capture from Canvas': 'キャンバスから取り込む',
  'Drag a box over your canvas and use it as the tip': 'キャンバス上を矩形で囲み、その部分を先端にします',
  'Open a canvas to capture a tip from it': '先端を取り込むにはキャンバスを開いてください',
  'Swap ink and empty areas of the current tip': '現在の先端のインク部分と空白部分を反転します',
  'Import an image to create a sampled tip.': '画像を読み込んでサンプル先端を作成します。',
  'Dark ink becomes the tip, paper becomes empty. Saved tips: {count}/{max}': '濃いインクが先端になり、紙の部分は空白になります。保存済み: {count}/{max}',
  'Tip applied, but the tip library is full — delete a few tips to keep new ones': '先端を適用しましたが、ライブラリがいっぱいです。新しい先端を保存するには不要な先端を削除してください',
  'That picture has no ink to turn into a tip': 'この画像には先端にできるインクがありません',
  'Nothing left after inverting this tip': '反転すると先端が空になります',
  'Drag a box over the artwork to capture a tip': '作品の上を矩形で囲んで先端を取り込んでください',
  'Canvas capture needs the desktop canvas engine': 'キャンバスからの取り込みにはデスクトップのキャンバスエンジンが必要です',
  'No ink found in that area — try a darker mark': 'その範囲にインクが見つかりません。もっと濃い描線で試してください',
  'Could not capture the canvas': 'キャンバスを取り込めませんでした',
  'Capturing tip...': '先端を取り込み中...',
  'Drag over the canvas to capture a brush tip · Esc to cancel': 'キャンバス上をドラッグしてブラシ先端を取り込みます · Escでキャンセル',
  'Cancel capture': '取り込みをキャンセル',
  'Live Preview ON — edits update drawn strokes in real time': 'ライブプレビュー: オン。変更が描いたストロークにすぐ反映されます',
  'Live Preview OFF — strokes stay frozen for comparison': 'ライブプレビュー: オフ。比較できるようにストロークを固定します',
  'Live': 'ライブ',
  'Show Sample S-Curve Stroke': 'S字のサンプルストロークを表示',
  'New Brush': '新規ブラシ',
  'No decoration brushes. Import (.inkb / .sut / .sutg) or click New to add one.': 'デコレーションブラシがありません。読み込む（.inkb / .sut / .sutg）か、「新規」をクリックして追加してください。',
  'Stabilizer Presets & Pull-String Mode': '手ブレ補正のプリセットと糸引きモード',
  'Pull': '糸引き',
  'Stabilizer Presets & Mode': '手ブレ補正のプリセットとモード',
  'Stabilizer Mode': '手ブレ補正モード',
  'CSP Smooth': 'CSP方式の補正',
  'Pull-String': '糸引き補正',
  'String Radius': '糸の長さ',
  'Stabilizer Presets': '手ブレ補正のプリセット',
  'Precision': '精密',
  'GPU Cursor Options': 'GPUカーソル設定',
  'GPU Brush Cursor Options (Center Dot, Crosshair, Direction Tick)': 'GPUブラシカーソル設定（中心点、十字線、方向マーク）',
  'Center Dot': '中心点',
  'Crosshair': '十字線',
  'Dot Min Radius': '点の最小半径',
  'Direction Tick': '方向マーク',
};
