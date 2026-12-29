import { TranslationDictionary } from '../types';

export const ES_BRUSHES: TranslationDictionary = {
  // ===========================================================================
  // 1. Contextual Disambiguation Keys
  // ===========================================================================
  'pressure::linear': 'Lineal',
  'pressure::soft': 'Suave',
  'pressure::hard': 'Duro',
  'pressure::G-Pen': 'Pluma G',
  'pressure::Firm': 'Firme',

  'pressureShort::Lin': 'Lin',
  'pressureShort::G': 'G',
  'pressureShort::Soft': 'Suave',
  'pressureShort::Firm': 'Firme',
  'pressureShort::Hard': 'Duro',

  'renderMode::stamp': 'Sello',
  'renderMode::bristle-ribbon': 'Cinta de cerda',
  'renderMode::bristle-hybrid': 'Cerda híbrida',

  'bristleProfile::round': 'Redondo',
  'bristleProfile::flat': 'Plano',
  'bristleProfile::filbert': 'Filbert',
  'bristleProfile::fan': 'Abanico',
  'bristleProfile::rake': 'Rastrillo',
  'bristleProfile::knife': 'Cuchillo',
  'bristleProfile::custom': 'Personalizado',

  'angleDynamics::Stroke': 'Dirección del trazo',
  'flip::Alt': 'Alterno',
  'flip::Rand': 'Aleatorio',
  'grainMap::Flow': 'Sigue el trazo',
  'textureMode::Compare': 'Densidad comparada',
  'textureMode::Height': 'Altura',
  'textureMode::Height (Linear)': 'Altura (lineal)',
  'textureMode::Outline': 'Contorno',
  'dualBlend::Lin Burn': 'Subexponer lineal',
  'dualBlend::Col Burn': 'Subexponer color',

  'mixingMode::Blend': 'Mezcla',
  'mixingMode::Running': 'Arrastre de color',
  'mixingMode::Smear': 'Difuminado',
  'mixingMode::Impasto': 'Empaste',

  'brushCategory::pen': 'Pluma',
  'brushCategory::sketch': 'Lápiz y boceto',
  'brushCategory::brush': 'Pincel',
  'brushCategory::blend': 'Mezcla y desenfoque',
  'brushCategory::natural-paint': 'Empaste y medios realistas',
  'brushCategory::texture-fx': 'Textura y efectos',
  'brushCategory::deco-background': 'Fondo',
  'brushCategory::deco-clothing': 'Vestuario y encaje',
  'brushCategory::deco-effect': 'Efectos',
  'brushCategory::custom': 'Importados y personalizados',
  'brushCategory::eraser': 'Borrador',

  'blendMode::Behind': 'Detrás',
  'blendMode::Clear': 'Borrar',
  'blendMode::Compare Density': 'Densidad comparada',

  'fill::Scale': 'Escala',
  'gradientType::linear': 'Lineal',
  'gradientType::radial': 'Radial',
  'gradientType::mesh': 'Malla',

  'shapeDrawMode::stroke': 'Trazo',
  'shapeDrawMode::fill': 'Relleno',
  'shapeDrawMode::both': 'Trazo y relleno',
  'shapeDrawMode::Stroke': 'Trazo',

  'penMode::draw': 'Dibujar',
  'penMode::edit': 'Editar nodos',

  'lineCap::Round': 'Redonda',
  'lineCap::Flat': 'Plana',
  'lineCap::Square': 'Cuadrada',

  'lineJoin::Sharp': 'Inglete (ángulo)',
  'lineJoin::Round': 'Redondeada',
  'lineJoin::Bevel': 'Bisel',

  'tool::brush': 'Pincel',
  'tool::eraser': 'Borrador',
  'tool::decoration': 'Decoración',
  'tool::eyedropper': 'Cuentagotas',
  'tool::pipette': 'Cuentagotas',
  'tool::hand': 'Mano',
  'tool::zoom': 'Zoom',
  'tool::rotate': 'Rotar',
  'tool::move': 'Mover capa',
  'tool::fill': 'Rellenar',
  'tool::gradient': 'Degradado',
  'tool::retouch': 'Retoque',
  'tool::pen': 'Pluma vectorial',
  'tool::shape': 'Figura',
  'tool::liquify': 'Licuar',
  'tool::select-rect': 'Selección rectangular',
  'tool::select-lasso': 'Selección lazo',
  'tool::select-wand': 'Selección automática',
  'tool::select-pen': 'Pluma de selección',
  'tool::select-eraser': 'Borrar selección',
  'tool::text': 'Texto',
  'tool::transform': 'Transformar',
  'tool::object': 'Objeto',
  'tool::frame': 'Marco de viñeta',
  'tool::3d': '3D',
  'tool::ruler': 'Regla',
  'tool::perspective-ruler': 'Regla de perspectiva',
  'tool::symmetry': 'Regla de simetría',
  'tool::crop': 'Recortar',

  // ===========================================================================
  // 2. Built-in Brush Sections, Categories, Badges & Group Tag Swatches
  // ===========================================================================
  Pen: 'Pluma',
  Sketch: 'Lápiz y boceto',
  Brush: 'Pincel',
  Blend: 'Mezcla',
  'Natural Paint': 'Empaste y medios realistas',
  Natural: 'Medios realistas',
  Paint: 'Empaste',
  'Texture & FX': 'Textura y efectos',
  FX: 'Efectos',
  Background: 'Fondo',
  Clothing: 'Vestuario y encaje',
  Effect: 'Efecto',
  Imported: 'Importados',
  'Imported / Custom': 'Importados y personalizados',
  Favorites: 'Favoritos',
  Eraser: 'Borrador',

  // Badges
  'brushBadge::Sketch': 'Boceto',
  Oil: 'Óleo',
  Dry: 'Seco',
  Acrylic: 'Acrílico',
  Knife: 'Cuchillo',
  Matte: 'Mate',
  Water: 'Acuarela',
  Pastel: 'Pastel',
  Ribbon: 'Cinta',
  Fan: 'Abanico',
  Ink: 'Tinta',
  Foliage: 'Follaje',
  Portrait: 'Retrato',
  Texture: 'Textura',
  Sky: 'Azul cielo',
  Glow: 'Brillo',
  Lineart: 'Lineart',
  Blender: 'Difuminador',
  Everyday: 'Básico',
  Charcoal: 'Carboncillo',
  Chalk: 'Tiza',
  Splash: 'Salpicadura',
  Glaze: 'Veladura',
  Detail: 'Detalle',
  'Dry Blend': 'Mezcla seca',
  Concept: 'Concepto',
  Atmosphere: 'Atmósfera',
  Patina: 'Materia',
  Impasto: 'Empaste',

  // Group Tag Swatches & Quick Colors
  Default: 'Predeterminado',
  Indigo: 'Índigo',
  Emerald: 'Esmeralda',
  Amber: 'Ámbar',
  Rose: 'Rosa',
  Violet: 'Violeta',
  White: 'Blanco',
  Black: 'Negro',
  'Soft White': 'Blanco suave',
  Red: 'Rojo',

  // ===========================================================================
  // 3. Built-in Preset Brushes (presetBrushes.ts — 34 Presets)
  // ===========================================================================
  'G-Pen': 'Pluma G',
  'Classic CSP G-Pen — Razor-Sharp Pressure Taper & Pen Tilt Swell':
    'Pluma G clásica de CSP: estrechamiento nítido por presión y engrosado por inclinación de la pluma',

  'Real G-Pen': 'Pluma G realista',
  'Authentic CSP Dip-Pen Nib — Jagged Porous Mask, Concave J-Curve & Pressure Nib Spread':
    'Plumilla de inmersión auténtica de CSP: máscara porosa irregular, curva en J cóncava y apertura de punta por presión',

  'Textured Pen': 'Pluma texturizada',
  'Authentic CSP Textured Pen — Random-Rotated Elliptical Nib with Compare-Density Edge Tooth':
    'Pluma texturizada auténtica de CSP: punta elíptica con rotación aleatoria y diente de borde por densidad comparada',

  'Rough Pen': 'Pluma áspera',
  'CSP Ribbon Rough Ink Pen — Organic Tiling Ink Strand with Pressure, Tilt & Velocity Dynamics':
    'Pluma de tinta rugosa en cinta de CSP: hebra de tinta orgánica con dinámica de presión, inclinación y velocidad',

  'Dot Pen': 'Pluma de puntos',
  '1-Bit Pixel Crisp Binary Pen (Zero Anti-Aliasing)':
    'Pluma binaria nítida de 1 píxel (sin suavizado de bordes)',

  Calligraphy: 'Caligrafía',
  'Broad-Edge Angled Chisel Nib with Thick/Thin Directional Contrast':
    'Punta biselada inclinada de borde ancho con contraste de gruesos y finos según la dirección',

  'Mechanical Pencil': 'Portaminas',
  'Firm 0.5mm Lead — Thin, Tilt-Independent, Crisp Edge & Minimal Grain':
    'Mina firme de 0,5 mm: fina, independiente de la inclinación, borde nítido y grano mínimo',

  'HB / 2B Pencil': 'Lápiz HB / 2B',
  'Classic Graphite — Moderate Tooth, Smooth Pressure Flow & Gentle Tilt Shading':
    'Grafito clásico: diente moderado, flujo suave con la presión y sombreado delicado al inclinar',

  '6B / 8B Pencil': 'Lápiz 6B / 8B',
  'Rich Soft Graphite — Strong Paper Tooth, Heavy-Pressure Clog & Broad Tilt Edge':
    'Grafito blando y denso: mucho diente de papel, tapado con presión fuerte y borde ancho al inclinar',

  'Charcoal Pencil': 'Lápiz de carboncillo',
  'Deep Matte Dry Carbon — Jagged Edge, Aggressive Tooth, Edge Crumbs & Tilt Shading':
    'Carbón seco mate y profundo: borde irregular, diente agresivo, migas en el borde y sombreado al inclinar',

  'Standard Chalk': 'Tiza',
  'Powdery Dry Chalk Stick — Heavy Mineral Tooth & Tilt Shading':
    'Barra de tiza seca y polvorienta: diente mineral grueso y sombreado al inclinar',

  'Alla-Prima Oil Flat': 'Plano al óleo alla prima',
  'Asymmetric Flat Hog-Bristle — Crisp Architectural Edge & Feathered Tail for Lost-and-Found Planes':
    'Cerda de jabalí plana asimétrica: borde arquitectónico nítido y cola difuminada para planos perdidos y encontrados',

  'Loaded Impasto Oil': 'Óleo en empaste cargado',
  'Chiseled Multi-Tuft Hog-Bristle Filbert — Bold Impasto Ridges & Rich Directional Color Drag':
    'Filbert de cerda de jabalí biselado con varias motas: crestas de empaste audaces y rico arrastre direccional del color',

  'Dry Bristle Rake': 'Rastrillo de cerda seca',
  'Separated Organic Bristle Clusters — Expressive Dry Highlights, Cheek Scratches, Hair & Fabric Tooth':
    'Grupos de cerda orgánica separados: luces secas expresivas, rayones en mejillas, pelo y diente de tela',

  'Concept Matte Chalk / Gouache': 'Tiza mate y gouache de concepto',
  'Sculptural Chipped Square Chalk + Mineral Dual Brush — Crisp Concept-Art Planes & Velvety Matte Tooth':
    'Tiza cuadrada desconchada escultórica y pincel dual mineral: planos nítidos de arte conceptual y diente mate aterciopelado',

  'Silky Portrait Round': 'Redondo sedoso para retrato',
  'Creamy Organic Portrait Round — Luminous Skin Glazing, Rose Petals & Velvety Pigment Blend':
    'Redondo orgánico cremoso para retrato: veladuras luminosas de piel, pétalos de rosa y mezcla de pigmento aterciopelada',

  'Canvas Scumble / Old Master': 'Frotado seco sobre lienzo (clásico)',
  'Multi-Tip Dry-Oil Scumble — Broken-Color Tweed, Umber Grounds & Linen Peak Patina':
    'Frotado seco al óleo con varias puntas: tweed de color quebrado, fondos de sombra tostada y pátina en las crestas del lino',

  'Soft Glaze Airbrush': 'Aerógrafo de veladura suave',
  'Silky Zero-Banding Airbrush — Atmospheric Halation, Soft Shadow Glazes & Luminous Glow':
    'Aerógrafo sedoso sin bandas: halación atmosférica, veladuras de sombra suaves y brillo luminoso',

  'Atmospheric Grain Shader': 'Sombreador de grano atmosférico',
  'Organic Mineral-Cloud Stipple — Dusty Skies, Painterly Film Grain & Textured Mist':
    'Punteado mineral orgánico en nube: cielos polvorientos, grano fílmico pictórico y niebla texturizada',

  'Detail & Specular Liner': 'Liner de detalle y brillos',
  'Springy Tapered Sable Detail Filbert — Crisp Gold Filigree, Eyelashes & Glowing Specular Glints':
    'Filbert de detalle de marta con rebote: filigrana dorada nítida, pestañas y destellos especulares brillantes',

  'Velvet Skin Blend': 'Mezclador de piel aterciopelado',
  'Silky Optical Skin Blender — Soft CSP Blur Diffusion & Kubelka-Munk Tonal Harmony':
    'Difuminador óptico sedoso para piel: difusión suave estilo CSP y armonía tonal Kubelka-Munk',

  'Oil Bristle Smudge': 'Difuminador de cerda al óleo',
  'Directional Flat Bristle Smudger — Pulls & Blends Wet Oil While Keeping Brushwork Alive':
    'Difuminador plano direccional de cerda: arrastra y mezcla óleo húmedo sin perder la pincelada',

  'Matte Chalk Blender': 'Mezclador de tiza mate',
  'Velvety Concept-Art Chalk Blender — Melts Hard Planes into Soft Matte Gradients with Tooth Intact':
    'Mezclador de tiza aterciopelado para concepto: funde planos duros en degradados mates suaves sin perder el diente',

  'Rake Hair & Fur Smear': 'Rastrillo de pelo y pelaje',
  'Fine Multi-Strand Rake Blender — Pulls Wispy Hair, Mane, Fur & Feather Threads Across Edges':
    'Mezclador de rastrillo multimecha fino: arrastra mechones sueltos, crines, pelaje y hebras de pluma por los bordes',

  'Canvas Scumble Melter': 'Fundido de textura de lienzo',
  'Porous Dry-Bristle Scumble Blender — Dissolves Hard Edges Directly into Authentic Canvas Grain':
    'Mezclador de cerda seca porosa: disuelve los bordes duros directamente en el grano auténtico del lienzo',

  'Wet Finger Tip': 'Yema húmeda',
  'CSP Finger Tip Smudger — Firm Directional Paint Pulling for Flowing Hair, Mist & Long Trails':
    'Difuminador de yema de CSP: arrastre firme y direccional de la pintura para pelo fluido, niebla y estelas largas',

  'Impasto Bristle Oil': 'Óleo de cerda en empaste',
  'Thick Tactile Oil Paint with Pronounced 3D Bristle Ridges, Specular Sheen & Linen Weave Fringes':
    'Pintura al óleo espesa y táctil con crestas de cerda en 3D marcadas, brillo especular y flecos del tejido del lino',

  'Creamy Oil Filbert': 'Filbert al óleo cremoso',
  'Buttery Oil Filbert with Per-Bristle Spatial Color Pickup & Vibrant Multi-Color Curved Streaks':
    'Filbert al óleo mantecoso con recogida espacial de color por cerda y vibrantes estrías curvas multicolor',

  'Stiff Separated Bristles with Crisp Parallel Tracks, Paint Exhaustion & Linen Weave Breakup':
    'Cerdas rígidas separadas: pistas paralelas nítidas, agotamiento de pintura y quiebre del tejido del lino',

  'Heavy Body Acrylic': 'Acrílico de cuerpo pesado',
  'Opaque Springy Flat Bristle Acrylic with Crisp Edges, Satin Relief & Controlled Wet Blending':
    'Acrílico opaco de cerda plana con rebote: bordes nítidos, relieve satinado y mezcla húmeda controlada',

  'Palette Knife': 'Espátula de pintura',
  'Sharp-Edged Painting Knife with Heavy Border Paint Ridges & Bold Spatial Scraping':
    'Espátula de pintura de filo agudo con crestas gruesas de pintura en el borde y raspado espacial audaz',

  'Velvet Gouache': 'Gouache aterciopelado',
  'Smooth Matte Opaque Gouache with Gentle Wet Reactivation & Fine Gesso Tooth':
    'Gouache opaco mate y suave con reactivación húmeda delicada y diente fino de yeso',

  'Granulating Watercolor': 'Acuarela granulada',
  'Translucent Watercolor Glaze with Wet Edge Rim & Pigment Settling into Cold-Press Valleys':
    'Veladura de acuarela translúcida con borde húmedo y pigmento que se asienta en los valles del prensado en frío',

  'Dry Bristle Blender': 'Mezclador de cerda seca',
  'Zero-Load Physical Fan Bristle Blender — Pulls & Harmonizes Paint with Relief Grooves Intact':
    'Mezclador físico de cerda en abanico sin carga: arrastra y armoniza la pintura conservando los surcos del relieve',

  'Soft Oil Pastel': 'Pastel al óleo blando',
  'Creamy Oil Pastel with Broad Stylus Tilt Shading & Crisp Coverage Across Rough Paper Peaks':
    'Pastel al óleo cremoso con sombreado amplio al inclinar y cobertura nítida sobre las crestas del papel rugoso',

  // ===========================================================================
  // 3a. Everyday Brushes & Erasers (11 Presets)
  // ===========================================================================
  'Maru Pen': 'Plumilla Maru',
  'Extra-Fine Round Nib — Hairline Strokes for Hair, Eyelashes & Hatching':
    'Plumilla redonda extrafina: trazos finísimos para pelo, pestañas y tramas',

  'Monoline Fineliner': 'Rotulador fino de línea uniforme',
  'Constant-Width Technical Liner — Panel Frames, Backgrounds & Mechanical Drawing':
    'Rotulador técnico de grosor constante: viñetas, fondos y dibujo mecánico',

  'Fude Brush Pen': 'Rotulador pincel Fude',
  'Flexible Japanese Brush Pen — Dramatic Thick-to-Thin Lines With a Dry, Streaky Tail':
    'Rotulador pincel japonés flexible: gran contraste de grosor y final seco y estriado',

  'Soft Airbrush': 'Aerógrafo suave',
  'Smooth Airbrush — Gradual Buildup for Shadows, Glow & Gradients':
    'Aerógrafo uniforme: acumulación gradual para sombras, brillos y degradados',

  'Hard Round': 'Redondo duro',
  'Crisp Round Brush — Pressure Controls Size':
    'Pincel redondo nítido: la presión controla el tamaño',

  'Soft Round': 'Redondo suave',
  'Soft-Edged Round Brush — Pressure Controls Opacity':
    'Pincel redondo de borde suave: la presión controla la opacidad',

  'Flat Color / Cel Shading': 'Color plano / Cel shading',
  'Even, Fully Opaque Color — Base Fills & Crisp Anime Shadows':
    'Color uniforme y totalmente opaco: rellenos base y sombras nítidas de anime',

  'Simple Blender': 'Mezclador simple',
  'Clean Round Blender — Smooths Colors Together With No Texture & No Added Paint':
    'Mezclador redondo limpio: funde los colores sin textura ni pintura añadida',

  'Hard Eraser': 'Borrador duro',
  'Crisp-Edged Eraser — Clean, Complete Removal':
    'Borrador de borde nítido: borrado limpio y completo',

  'Soft Eraser': 'Borrador suave',
  'Feathered Eraser — Fades Edges & Shading, Pressure Controls Strength':
    'Borrador difuminado: desvanece bordes y sombras, la presión controla la fuerza',

  'Kneaded Eraser': 'Goma moldeable',
  'Putty Eraser — Lifts Pencil Little by Little, Lighter With Every Pass':
    'Goma maleable: levanta el lápiz poco a poco, más claro con cada pasada',

  // ===========================================================================
  // 3b. Pro & Blender Expanded Built-in Preset Brushes (28 New Presets)
  // ===========================================================================
  'Clean Lineart Inker': 'Entintador de línea limpia',
  'Ultra-Predictable Pointed Kolinsky Drop — Silky Tapered Manga & Anime Lineart':
    'Punta Kolinsky afilada muy predecible: lineart de manga y anime sedoso con estrechamiento',

  'Rough Ink Pen': 'Pluma de tinta áspera',
  'Expressive Hand-Cut Rough Nib — Dynamic Ink-Bleed Tooth for Comics & Concept Lines':
    'Punta rugosa cortada a mano expresiva: diente dinámico con sangrado de tinta para cómic y líneas de concepto',

  'Chisel Marker': 'Rotulador biselado',
  'Beveled Felt Chisel Marker — Layered Translucent Multiply Glaze for Copic-Style Shading':
    'Rotulador de fieltro biselado: veladuras translúcidas en multiplicar por capas para sombreado estilo Copic',

  'Bold Concept Marker': 'Rotulador de concepto grueso',
  'Wide Opaque Chisel Marker — Bold Graphic Silhouette & Thumbnail Blocking':
    'Rotulador biselado ancho y opaco: silueta gráfica audaz y bloqueo de miniaturas',

  'Silky Sketcher': 'Lápiz de boceto sedoso',
  'Forgiving Everyday Graphite Pencil — Smooth Pressure Response & Warm Cotton Tooth':
    'Lápiz de grafito indulgente para el día a día: respuesta suave a la presión y diente cálido de algodón',

  'Textured Graphite Pencil': 'Lápiz de grafito texturizado',
  'Classic 2B/4B Wooden Pencil — Responsive Pen-Tilt Broad Shading Over Crisp Tooth':
    'Lápiz de madera 2B/4B clásico: sombreado amplio que responde a la inclinación sobre un diente nítido',

  'Soft 6B Shading Pencil': 'Lápiz de sombreado 6B blando',
  'Rich Velvety 6B Graphite Lead — Expressive Life Drawing, Hatching & Deep Tonal Shadows':
    'Mina de grafito 6B densa y aterciopelada: dibujo del natural expresivo, tramado y sombras tonales profundas',

  'Academic Charcoal Stick': 'Barra de carboncillo académica',
  'Broad Snapped Charcoal Bar — Sweeping Side-of-Stick Figure Shading Over Rough Paper Tooth':
    'Barra de carbón ancha y partida: sombreado de figura amplio con el lado de la barra sobre el diente del papel rugoso',

  'Compressed Charcoal': 'Carboncillo comprimido',
  'Crisp Compressed Charcoal Point — Razor Anatomy Construction Lines & Deep Core Shadows':
    'Punta de carbón comprimido nítida: líneas de construcción anatómica afiladas y sombras internas profundas',

  'White Chalk Scumble': 'Frotado de tiza blanca',
  'Worn Beveled Conte & Chalk Wedge — Luminous Opaque Highlights Across Toned Paper Grain':
    'Cuña gastada de conté y tiza: luces opacas luminosas sobre el grano del papel tonalizado',

  'Planar Clay Strip': 'Tira de arcilla de planos',
  'Chamfered Sculptural Clay Strip — Architectural Planes, Portrait Blocking & Clean Form Facets':
    'Tira de arcilla esculpida y achaflanada: planos arquitectónicos, bloqueo de retrato y facetas de forma limpias',

  'Lost & Found Edge': 'Borde perdido y encontrado',
  'Half-Hard / Half-Soft Crescent Wedge — Carve Razor Silhouettes & Soft Form Shadows in One Stroke':
    'Cuña de medialuna mitad dura y mitad blanda: talla siluetas afiladas y sombras de forma suaves en un solo trazo',

  'Soft Sculpt Paint': 'Pintura de modelado suave',
  'Buttery Soft Velvet Shader — Effortless Forgiving Tonal Modeling with Zero Digital Banding':
    'Sombreador de terciopelo blando y mantecoso: modelado tonal indulgente sin ningún bandeado digital',

  'Comfy Flat Gouache': 'Gouache plano cómodo',
  'Creamy Opaque Matte Gouache — Dual-Brush Mineral Tooth for Vibrant Everyday Illustration':
    'Gouache mate opaco y cremoso: diente mineral de pincel dual para ilustración vibrante de uso diario',

  'Alla Prima Portrait Flat': 'Plano de retrato alla prima',
  'Expressive Hog-Bristle Portrait Flat — Crisp Leading Edge, Feathered Tail & Pigment Mixing':
    'Plano de cerda de jabalí expresivo para retrato: borde de ataque nítido, cola difuminada y mezcla de pigmento',

  'Classical Oil Filbert': 'Filbert al óleo clásico',
  'Loaded Multi-Tuft Hog Filbert — Lush Parallel Oil Ridges & Creamy Running-Color Blending':
    'Filbert de jabalí cargado con varias motas: crestas paralelas frondosas y mezcla cremosa de color arrastrado',

  'Splash Speed Rake': 'Rastrillo de cerda y salpicadura',
  'Multi-Tine Organic Bristle Rake — Dramatic Hair Streaks, Hatching & Sweeping Motion Energy':
    'Rastrillo de cerda orgánica multidentado: mechones dramáticos, tramado y energía de movimiento amplio',

  'Old Master Sfumato Glaze': 'Veladura sfumato clásica',
  'Whisper-Soft Velvety Airbrush Glaze — Luminous Atmospheric Rim Glow & Banding-Free Shadows':
    'Veladura de aerógrafo aterciopelada muy suave: brillo atmosférico en el contorno y sombras sin bandas',

  'Kolinsky Detail Sable': 'Marta Kolinsky de detalle',
  'Needle-Pointed Kolinsky Sable — Precision Highlights, Eyelashes, Filigree & Final Polish':
    'Marta Kolinsky con punta de aguja: brillos precisos, pestañas, filigrana y acabado final',

  'Painterly Oil Smear': 'Arrastre al óleo pictórico',
  'Directional Oil-Bristle Smear — Pushes Thick Wet Paint in Tactile Trails Without Mush':
    'Arrastre direccional de cerda al óleo: empuja pintura espesa y húmeda en estelas táctiles sin embarrar',

  'Feathered Soften Mop': 'Mopa suave de plumas',
  'Fanned Goat-Hair Feather Mop — Melts Hard Edges Into Gossamer Hair, Wings & Ethereal Blur':
    'Mopa de pelo de cabra en abanico: funde bordes duros en pelo vaporoso, alas y desenfoque etéreo',

  'Charcoal Tortillon': 'Tortillon para carboncillo',
  'Rolled Paper Blending Stump — Velvety Charcoal & Chalk Shading Preserving Paper Grain':
    'Difumino de papel enrollado: sombreado aterciopelado de carbón y tiza conservando el grano del papel',

  'Hair & Fur Rake Smudge': 'Difuminador rastrillo para pelo y pelaje',
  'Multi-Strand Fine Hair Rake — Pulls Wispy Curls, Feathers, Fur & Painterly Edge Breakup':
    'Rastrillo fino de pelo multimecha: arrastra rizos sueltos, plumas, pelaje y quiebres pictóricos del borde',

  'Craggy Rock & Cliff': 'Roca y acantilado',
  'Fractured Angular Cliff Shards — Instant Environment Silhouettes & Weathered Stone Facets':
    'Esquirlas angulares fracturadas de acantilado: siluetas de entorno instantáneas y facetas de piedra erosionada',

  'Eclipse Smoke & Mist': 'Humo y bruma de eclipse',
  'Billowing Multi-Lobed Cloud & Smoke Puffs — Volumetric Mist, Fog & Backlit Atmosphere':
    'Bocanadas de nube y humo de varios lóbulos: bruma volumétrica, niebla y atmósfera a contraluz',

  'Ember & Dust Spatter': 'Chispas y polvo',
  'Organic Multi-Drop Flick Spatter — Glowing Embers, Dust Motes, Sea Spray & Paint Specks':
    'Salpicadura orgánica de varias gotas: brasas encendidas, motas de polvo, espuma de mar y motas de pintura',

  'Raw Canvas Scumble': 'Frotado seco sobre lienzo crudo',
  'Broken-Color Old Master Canvas Scumble — Mottled Stone Wash & Painterly Ground Patina':
    'Frotado seco de maestro antiguo con color quebrado: aguada de piedra moteada y pátina de fondo pictórica',

  'Gilded Trowel Knife': 'Espátula de paleta dorada',
  'Pointed Diamond Trowel Blade — Crisp Metallic Impasto Scrapes & Sculptural Specular Flecks':
    'Hoja de paleta en punta de diamante: raspados de empaste metálico nítidos y motas especulares esculpidas',

  // ===========================================================================
  // 3c. v6 Expanded Chalk, Realistic Pencil & Master Painterly Catalog
  // ===========================================================================
  'Mechanical Drafting 0.3mm': 'Portaminas técnico 0,3 mm',
  'Precision 0.3mm Polymer Graphite — Crisp Technical Drafting Lines & Subtle Paper Tooth':
    'Grafito polímero de 0,3 mm de precisión: líneas técnicas nítidas y sutil diente de papel',

  'Fine HB Graphite': 'Grafito HB fino',
  'Classic Studio HB Wooden Pencil — Crisp Tapered Construction Lines & Natural Tooth Buildup':
    'Lápiz de madera HB de estudio clásico: líneas de construcción nítidas con estrechamiento y acumulación natural de diente',

  'Soft 2B Sketching Pencil': 'Lápiz de boceto 2B blando',
  'Hand-Sharpened 2B Artist Pencil — Crisp Upright Sketching & Broad Side-of-Lead Tilt Shading':
    'Lápiz de artista 2B afilado a mano: boceto nítido de pie y sombreado amplio con el lado de la mina',

  'Velvety 6B Shading Pencil': 'Lápiz de sombreado 6B aterciopelado',
  'Lush Velvety 6B Graphite Lead — Broad Side-of-Lead Shading, Hatching & Deep Tonal Shadows':
    'Mina de grafito 6B densa y aterciopelada: sombreado amplio con el lado de la mina, tramado y sombras tonales profundas',

  'Charcoal & Conté Pencil': 'Lápiz de carbón y conté',
  'Dense Velvety Conté & Wax Pencil — Rich Matte Darks Catching Sanded Paper Tooth':
    'Lápiz de conté y cera denso y aterciopelado: oscuros mates ricos que atrapan el diente del papel lijado',

  'Dry Vine Charcoal': 'Carbón de vid seco',
  'Snapped Vine Charcoal Bar — Airy Velvety Figure Blocking Over Laid Paper Tooth':
    'Barra de carbón de vid partida: bloqueo de figura ligero y aterciopelado sobre el diente del papel verjurado',

  'Crisp Compressed Charcoal Point — Razor Anatomy Lines & Deep Core Shadows':
    'Punta de carbón comprimido nítida: líneas anatómicas afiladas y sombras internas profundas',

  'Dusty Sidewalk Chalk': 'Tiza de acera polvorienta',
  'Porous Fractured Calcium Chalk — Airy Mineral Tooth, Crumble Edges & Progressive Pressure Fill':
    'Tiza cálcica porosa y fracturada: diente mineral ligero, bordes desmenuzados y relleno progresivo con la presión',

  'Compressed Pastel Chalk': 'Tiza pastel comprimida',
  'Velvety Artist Pastel Chalk — Creamy Dense Pigment Laydown Catching Sanded Board Peaks':
    'Tiza pastel de artista aterciopelada: pigmento denso y cremoso que atrapa las crestas del tablero lijado',

  'Square Conté Chalk Stick': 'Barra de conté cuadrada',
  'Chamfered Square Conté Block — Crisp Architectural Edge Lines Upright & Wide Planar Shading on Tilt':
    'Bloque de conté cuadrado achaflanado: líneas de borde arquitectónicas nítidas de pie y sombreado plano amplio al inclinar',

  'Textured Chalk Lay-in': 'Base de tiza texturizada',
  'Broad Broken-Tooth Chalk Bar — Sweeping Tonal Planes & Chiaroscuro Atmospheric Underlays':
    'Barra de tiza ancha con diente quebrado: planos tonales amplios y bases atmosféricas de claroscuro',

  'Worn Beveled Chalk Wedge — Luminous Opaque Highlights Across Toned Paper Grain':
    'Cuña de tiza gastada: luces opacas luminosas sobre el grano del papel tonalizado',

  'Alla-Prima Portrait Hog Flat': 'Plano de jabalí alla prima para retrato',
  'Directional Hog-Bristle Portrait Flat — Confident Anatomical Planes, Splayed Bristle Edges & Wet Mixing':
    'Plano direccional de cerda de jabalí para retrato: planos anatómicos seguros, bordes de cerda abiertos y mezcla húmeda',

  'Loaded Multi-Tuft Hog Filbert — Buttery Parallel Oil Ridges & Luminous Wet-Into-Wet Flesh Shifts':
    'Filbert de jabalí cargado con varias motas: crestas paralelas mantecosas y cambios de carne luminosos húmedo sobre húmedo',

  'Woven-Linen Dry Scumble': 'Frotado seco sobre lino',
  'Frayed Dry-Brush Scumble Tuft — Airy Broken Highlights Catching Raised Portrait Linen Weave':
    'Mota de frotado seco con pincel deshilachado: luces quebradas ligeras que atrapan el tejido en relieve del lino de retrato',

  'Luminous Translucent Classical Glaze — Silky Multi-Pass Flesh Warmth & Deep Umbers Over Linen Tooth':
    'Veladura clásica luminosa y translúcida: calidez de carne sedosa en varias pasadas y sombras tostadas profundas sobre el diente del lino',

  'Planar Gouache Bright': 'Gouache plano de planos',
  'Crisp Matte Gouache Bright Chisel — Angular Realist Planes & Velvet Opaque Body on Primed Panel':
    'Bisel de gouache mate nítido: planos realistas angulares y cuerpo opaco aterciopelado sobre panel imprimado',

  'Silky Feathered Hair & Wisp': 'Pelo sedoso y mechones finos',
  'Tapered Multi-Strand Sable Wisp — Expressive Stray Curls, Eyelashes, Brows & Feathered Hair Edges':
    'Mechón de marta multimecha con estrechamiento: rizos sueltos expresivos, pestañas, cejas y bordes de pelo difuminados',

  'Needle-Pointed Kolinsky Sable — Precision Highlights, Crisp Accents, Filigree & Final Polish':
    'Marta Kolinsky con punta de aguja: brillos precisos, acentos nítidos, filigrana y acabado final',

  'Chalk Grain Blender': 'Mezclador de grano de tiza',
  'Folded Chamois Chalk Blender — Smoothly Blends Pastel & Chalk Transitions While Preserving Dry Tooth':
    'Mezclador de tiza de gamuza doblada: funde con suavidad las transiciones de pastel y tiza conservando el diente seco',

  'Charcoal & Chalk Tortillon': 'Tortillon para carbón y tiza',
  'Rolled Paper Blending Stump — Tooth-Preserving Dry Smudge for Charcoal, Graphite & Pastel':
    'Difumino de papel enrollado: difuminado seco que conserva el diente para carbón, grafito y pastel',

  'Velvet Chamois Softener': 'Suavizador de gamuza aterciopelado',
  'Supple Suede Chamois Pad — Delicate Tonal Graphite & Portrait Chalk Blending on Sketch Paper':
    'Almohadilla de gamuza suave: fundido delicado del grafito tonal y la tiza de retrato sobre papel de boceto',

  'Luminous Sfumato Mop': 'Mopa sfumato luminosa',
  'Fanned Goat-Hair Sfumato Mop — Melts Hard Edges Into Seamless Classical Skin & Atmospheric Glow':
    'Mopa sfumato de pelo de cabra en abanico: funde bordes duros en piel clásica continua y brillo atmosférico',

  'Sculptural Impasto Oil': 'Óleo de empaste escultórico',
  'Creamy Alla-Prima Oil Impasto — Tactile 3D Bristle Ridges, Matte-Satin Sheen & Portrait Linen Tooth':
    'Empaste al óleo alla prima cremoso: crestas de cerda táctiles en 3D, brillo mate satinado y diente del lino de retrato',

  'Buttery Portrait Oil Filbert — Velvety Wet-Into-Wet Temperature Shifts & Soft Satin Bristle Flow':
    'Filbert al óleo para retrato mantecoso: cambios de temperatura húmedo sobre húmedo aterciopelados y flujo de cerda satinado suave',

  'Stiff Separated Bristles — Crisp Parallel Tracks, Paint Exhaustion & Classical Linen Breakup':
    'Cerdas rígidas separadas: pistas paralelas nítidas, agotamiento de pintura y quiebre del lino clásico',

  'Opaque Springy Flat Bristle Acrylic — Crisp Planar Edges, Low-Glare Satin Relief & Primed Panel Tooth':
    'Acrílico opaco de cerda plana con rebote: bordes planos nítidos, relieve satinado de bajo brillo y diente del panel imprimado',

  'Broken Palette Knife': 'Espátula de paleta quebrada',
  'Sharp-Edged Painting Knife — Clean Impasto Ridges, Painterly Edge Break & Tactile Satin Scrape':
    'Espátula de pintura de filo agudo: crestas de empaste limpias, quiebre pictórico del borde y raspado satinado táctil',

  'Smooth Matte Opaque Gouache — Gentle Wet Reactivation & Velvety Primed Panel Finish':
    'Gouache opaco mate y suave: reactivación húmeda delicada y acabado aterciopelado sobre panel imprimado',

  'Granulating Watercolor Bloom': 'Floración de acuarela granulada',
  'Translucent Watercolor Bloom — Delicate Wet-Edge Rim & Organic Pigment Settling into Cold-Press Valleys':
    'Floración de acuarela translúcida: borde húmedo delicado y asentamiento orgánico del pigmento en los valles del prensado en frío',

  'Woven-Canvas Oil Pastel': 'Pastel al óleo sobre lienzo',
  'Creamy Artist Oil Pastel — Rich Toothy Drag Across Woven Portrait Linen with Broad Tilt Shading':
    'Pastel al óleo cremoso de artista: arrastre rico con diente sobre el lino de retrato tejido y sombreado amplio al inclinar',

  'Alla-Prima Hog Flat': 'Plano de jabalí alla prima',
  'Broad Chiseled Alla-Prima Hog Flat — Bold Matte-Satin Oil Planes & Tactile Canvas Weave':
    'Plano de jabalí ancho y biselado alla prima: planos al óleo mates satinados audaces y tejido de lienzo táctil',

  'Velvety Zero-Gloss Casein Illustration Paint — Opaque Creamy Coverage & Primed Panel Scumble':
    'Pintura de caseína para ilustración aterciopelada y sin brillo: cobertura opaca cremosa y frotado seco sobre panel imprimado',

  'Pointed Diamond Trowel Blade — Sculptural Impasto Ridges & Tasteful Satin Highlight Scrapes':
    'Hoja de paleta en punta de diamante: crestas de empaste escultóricas y raspados de brillo satinado de buen gusto',

  'Organic Sponge Stipple': 'Punteado de esponja natural',
  'Porous Natural Sea-Sponge Stipple — Organic Foliage, Skin Texture, Mottled Washes & Patina':
    'Punteado con esponja marina natural porosa: follaje orgánico, textura de piel, aguadas moteadas y pátina',

  'Painterly Pigment Spatter': 'Salpicadura de pigmento pictórica',
  'Organic Multi-Drop Flick Spatter — Glowing Embers, Paint Flecks, Sea Spray & Dust Motes':
    'Salpicadura orgánica de varias gotas: brasas encendidas, motas de pintura, espuma de mar y polvo',

  'Broken-Color Old Master Canvas Scumble — Mottled Stone Wash & Painterly Linen Ground Patina':
    'Frotado seco de maestro antiguo con color quebrado: aguada de piedra moteada y pátina pictórica de fondo de lino',

  'Chalk Dust Atmosphere': 'Atmósfera de polvo de tiza',
  'Airy Powdery Chalk Haze — Soft Scattered Pastel Grain for Sunbeams, Atmospheric Depth & Soft Vignettes':
    'Neblina de tiza polvorienta y ligera: grano pastel suave y disperso para rayos de sol, profundidad atmosférica y viñetas suaves',

  // ===========================================================================
  // 4. Built-in Pro Preset Brushes (proPresetBrushes.ts — 36 Presets)
  // ===========================================================================
  'Soft Tapered Liner': 'Liner suave con estrechamiento',
  'Silky Painted-Ink Sable Nib — Razor Start/End Taper for Hair Wisps, Glasses & Painterly Lineart':
    'Punta de marta con tinta pintada: entrada y salida afiladas para mechones sueltos, gafas y lineart pictórico',

  'Sumi Brush Pen': 'Pincel de tinta sumi',
  'Expressive Wolf-Hair Fude Brush — Juicy Ink Pools with Organic Dry-Paper Bristle Breakup':
    'Pincel fude de pelo de lobo expresivo: charcos de tinta jugosos con quiebre de cerda orgánico sobre papel seco',

  'Silk Thread Multi-Line': 'Multilínea de hilo de seda',
  'Flowing 5-Filament Embroidery Ribbon — Curved Gold Veil Patterns, Filigree & Hair Ribbons':
    'Cinta de bordado de 5 filamentos que fluye: patrones de velo dorado curvos, filigrana y cintas de pelo',

  'Hair Strand & Lash': 'Mechón y pestaña',
  'Gossamer 3-Filament Hair Liner — Natural Flyaway Strands, Wispy Bangs, Brows & Eyelashes':
    'Liner de pelo de 3 filamentos vaporoso: mechones naturales sueltos, flequillos finos, cejas y pestañas',

  'Vine Charcoal Wash': 'Aguada de carbón de vid',
  'Velvety Soft Willow Charcoal — Sweeping Chiaroscuro Value Washes & Smoky Portrait Grounds':
    'Carbón de sauce blando y aterciopelado: aguadas de valor de claroscuro amplias y fondos de retrato ahumados',

  'Flat Charcoal Block': 'Bloque plano de carbón',
  'Snapped Square Carbon Stick — Razor Chisel Corner for Planes & Broad Matte Tilt Shading':
    'Barra de carbón cuadrada partida: esquina biselada afilada para planos y sombreado mate amplio al inclinar',

  'Conté Crayon': 'Crayón conté',
  'Old Master Wax-Mineral Crayon — Creamy Life-Drawing Buildup & Crisp Gesso Tooth':
    'Crayón de cera y mineral de maestro antiguo: acumulación cremosa en dibujo del natural y diente nítido de yeso',

  'Animation Sketch Pencil': 'Lápiz de boceto de animación',
  'Smooth Waxy Col-Erase Rough Pencil — Effortless Gesture Lines, Character Roughs & Clean Tooth':
    'Lápiz de color rugoso Col-Erase suave y ceroso: líneas de gesto ágiles, bocetos de personaje y diente limpio',

  'Hard Square Block-In': 'Bloqueo cuadrado duro',
  'Architectural Chisel Square — Crisp Facial Planes, Cast Shadows & Faceted Metallic Reflections':
    'Cuadrado biselado arquitectónico: planos faciales nítidos, sombras proyectadas y reflejos metálicos facetados',

  'Painterly Gouache Flat': 'Gouache plano pictórico',
  'Layered Opaque-Watercolor Flat — Overlapping Translucent Cloth Folds with Subtle Wet-Edge Pooling':
    'Plano de acuarela opaca por capas: pliegues de tela translúcidos superpuestos con sutiles charcos de borde húmedo',

  'Hard Round Pressure Painter': 'Redondo duro con presión',
  'Pro Digital Painting Workhorse — Crisp Tapered Oval with Smooth Pressure Opacity & Perceptual Glazing':
    'Caballo de batalla de la pintura digital profesional: óvalo nítido con opacidad suave por presión y veladuras perceptivas',

  'Silky Hair & Fur Locks': 'Mechones de pelo sedosos',
  'Tapered Multi-Strand Sable Hair Brush — Glossy Layered Bangs, Flowing Locks & Soft Fur':
    'Pincel de marta multimecha con estrechamiento: flequillos brillantes por capas, mechones fluidos y pelaje suave',

  'Dry-Brush Hair Sheen': 'Brillo de pelo a pincel seco',
  'Textured Flat Highlight Bristle + Mineral Dual Brush — Luminous Crown Hair Sheen & Silk Shimmer':
    'Cerda plana texturizada para brillos más pincel dual mineral: brillo de corona luminoso y destello de seda',

  'Expressive Concept Bristle': 'Cerda expresiva de concepto',
  '4-Tip Fractured Hog-Bristle + Dual Tooth — Sweeping Fantasy Cloaks, Moody Skies & Bold Concept Strokes':
    'Cerda de jabalí fracturada de 4 puntas con diente dual: capas de fantasía amplias, cielos sombríos y trazos de concepto audaces',

  'Wedge & Chisel Painter': 'Pintor de cuña y bisel',
  'Asymmetric Diagonal Bevel Wedge — Razor Architectural Leading Corner & Soft Feathered Gouache Heel':
    'Cuña diagonal asimétrica: esquina de ataque arquitectónica nítida y talón de gouache difuminado',

  'Soft Watercolor Wash': 'Aguada de acuarela suave',
  'Organic Translucent Mop Glaze — Wet-Edge Pigment Pooling & Delicate Cold-Press Bloom':
    'Veladura de mopa orgánica translúcida: charcos de pigmento con borde húmedo y floración delicada en prensado en frío',

  'Silky Blush & Skin Airbrush': 'Aerógrafo de rubor y piel',
  'Perceptual Subsurface Skin Airbrush — Luminous Cheek Blush, Nose Warmth & Silky Atmospheric Halos':
    'Aerógrafo de piel subsuperficial perceptivo: rubor luminoso en mejillas, calidez de nariz y halos atmosféricos sedosos',

  'Metallic & Gold Impasto': 'Empaste metálico y oro',
  'Crisp Hammered-Facet Lozenge — Gold Coins, Chrome Chokers, Wet Lip Highlights & Eye Catchlights':
    'Rombo facetado martillado nítido: monedas de oro, gargantillas cromadas, brillos húmedos de labios y destellos en los ojos',

  'Charcoal Blending Stump': 'Difumino de carbón',
  'Rolled-Paper Tortillon Stump — Rubs Charcoal & Graphite into Velvety Shadows While Keeping Paper Tooth':
    'Difumino de papel enrollado: frota carbón y grafito en sombras aterciopeladas sin perder el diente del papel',

  'Painterly Gouache Melter': 'Fundido de gouache pictórico',
  'Feathered Flat Gouache Blender — Softens Hard Folds & Hair-to-Skin Transitions Without Plastic Blur':
    'Mezclador de gouache plano difuminado: suaviza pliegues duros y transiciones de pelo a piel sin desenfoque plástico',

  'Atmospheric Mist & Smoke Smudge': 'Difuminador de bruma y humo',
  'Turbulent Cloud-Wisp Smudger — Pulls Paint into Curling Dark Smoke, Magic Vapor & Drifting Fog':
    'Difuminador de volutas de nube turbulentas: arrastra la pintura hacia humo oscuro rizado, vapor mágico y niebla a la deriva',

  'Palette Knife Smudge': 'Difuminador de espátula',
  'Sharp-Edged Knife Scraper Blender — Pulls Crisp Architectural Paint Planes, Water & Cloth Streaks':
    'Mezclador raspador de filo agudo: arrastra planos de pintura arquitectónicos nítidos, agua y estrías de tela',

  'Wide Hog-Bristle Flat': 'Plano ancho de cerda de jabalí',
  'Broad Chiseled Alla-Prima Hog Flat — Bold Architectural 3D Oil Planes with Crisp Paint Ridges':
    'Plano de jabalí ancho y biselado alla prima: planos al óleo tridimensionales audaces con crestas de pintura nítidas',

  'Splayed Bristle Fan': 'Abanico de cerda abierta',
  'Wide Splayed Physical Fan Brush — Organic Foliage, Pine Needles, Grass & Expressive Hair Sweeps':
    'Pincel abanico físico ancho: follaje orgánico, acículas de pino, hierba y barridos de pelo expresivos',

  'Sumi Ink Wash': 'Aguada de tinta sumi',
  'Fluid East Asian Sumi Bristle — Rich Wet-Edge Paper Bloom with Dry Flying-White Exhaustion':
    'Cerda sumi oriental fluida: floración rica de borde húmedo con agotamiento de blanco volado en seco',

  'Matte Casein & Tempera': 'Caseína y témpera mate',
  'Velvety Zero-Gloss Casein Illustration Paint — Opaque Creamy Coverage & Dry Gesso Scumble':
    'Pintura de caseína para ilustración aterciopelada y sin brillo: cobertura opaca cremosa y frotado seco de yeso',

  'Painterly Canopy Leaves': 'Hojas de copa pictóricas',
  '4-Tip Hand-Painted Botanical Leaves — Scattered Forest Canopies with Subtle Sunlight Color Jitter':
    'Hojas botánicas de 4 puntas pintadas a mano: copas de bosque dispersas con sutil vibración de color por la luz del sol',

  'Bokeh Soft Leaves': 'Hojas suaves en bokeh',
  'Out-of-Focus Depth-of-Field Leaves — Cinematic Foreground Framing & Drifting Wind-Blown Foliage':
    'Hojas fuera de foco por profundidad de campo: encuadre cinematográfico en primer plano y follaje arrastrado por el viento',

  'Skin Freckles & Pores': 'Pecas y poros',
  '4-Tip Organic Micro-Constellations — Realistic Portrait Freckles, Nose-Bridge Speckle & Skin Pores':
    'Microconstelaciones orgánicas de 4 puntas: pecas realistas de retrato, moteado del puente nasal y poros de piel',

  'Dark Smoke & Vapor': 'Humo negro y vapor',
  '4-Tip Domain-Warped Turbulent Smoke + Dual Erosion Mask — Necrotic Tendrils, Fog & Magic Mist':
    'Humo turbulento de distorsión de dominio de 4 puntas con máscara de erosión dual: zarcillos necróticos, niebla y bruma mágica',

  'Craggy Rock & Weathered Bone': 'Roca y hueso erosionado',
  '4-Tip Fractured Mineral Shards + Dual Tooth — Jagged Mountains, Skull Pauldrons & Ancient Metal':
    'Esquirlas minerales fracturadas de 4 puntas con diente dual: montañas dentadas, hombreras de calavera y metal antiguo',

  'Ash, Embers & Ink Spatter': 'Ceniza, brasas y salpicadura',
  '4-Tip Organic Splatter Constellations — Swirling Fire Embers, Volcanic Ash, Snow & Ink Spray':
    'Constelaciones de salpicadura orgánicas de 4 puntas: brasas de fuego arremolinadas, ceniza volcánica, nieve y aerosol de tinta',

  'Painterly Cumulus Clouds': 'Cúmulos pictóricos',
  '4-Tip Sculpted Sky Puffs — Crisp Sunlit Upper Billows & Soft Atmospheric Bases for Epic Skies':
    'Nubes esculpidas de 4 puntas: cúmulos superiores nítidos al sol y bases atmosféricas suaves para cielos épicos',

  'Woven Cloth & Brocade Grain': 'Tejido y brocado',
  'Cross-Woven Textile & Twill Pad — Embroidered Sleeves, Medieval Cloaks & Tapestry Weave Highlights':
    'Almohadilla de textil y sarga entretejida: mangas bordadas, capas medievales y brillos de tapiz',

  'Luminous Magic & Rim Glow': 'Magia luminosa y brillo de contorno',
  'Optical Add-Glow Point-Spread Bloom — Glowing Magic Lanterns, Backlit Rim Light & Sunbeams':
    'Floración de punto de luz en adición óptica: faroles mágicos brillantes, luz de contorno a contraluz y rayos de sol',

  'Fine Film & Stipple Dust': 'Grano fílmico y polvo fino',
  '3-Tip Stochastic Micro-Stipple Dust — Tactile Portrait Film Grain, Dust Motes & Subtle Finish':
    'Polvo de micropunteado estocástico de 3 puntas: grano fílmico táctil de retrato, motas de polvo y acabado sutil',

  // ===========================================================================
  // 5. Built-in Decoration Brushes (decorationBrushes.ts — 26 Presets)
  // ===========================================================================
  Building: 'Edificios',
  'Multi-tip manga cityscape buildings with primary outline and secondary fill':
    'Edificios de ciudad manga de varias puntas con contorno principal y relleno secundario',

  Cloud: 'Nubes',
  'Soft scattered cloud clusters for sky backgrounds':
    'Grupos de nubes suaves y dispersas para fondos de cielo',

  Grass: 'Hierba',
  'Randomized grass tuft scatter for ground and foliage':
    'Matas de hierba dispersas al azar para suelo y follaje',

  Trees: 'Árboles y bosque',
  'Multi-tip tree silhouettes for instant forest backgrounds':
    'Siluetas de árboles de varias puntas para fondos de bosque instantáneos',

  'Star Lace': 'Encaje de estrellas',
  'Continuous ribbon star-pattern lace trim':
    'Encaje continuo en cinta con patrón de estrellas',

  'Sakura Lace': 'Encaje de sakura',
  'Continuous ribbon cherry-petal lace trim':
    'Encaje continuo en cinta con patrón de pétalos de cerezo',

  'Cross Lace': 'Encaje de cruces',
  'Continuous ribbon gothic cross lace trim':
    'Encaje continuo en cinta con patrón gótico de cruces',

  'Rope Ribbon': 'Cinta de cuerda',
  'Dual-tone twisted rope ribbon trim':
    'Cinta decorativa de cuerda trenzada en dos tonos',

  'Sheer Scallop': 'Encaje festoneado translúcido',
  'Dual-tone delicate sheer scalloped lace ribbon':
    'Cinta de encaje festoneada delicada y translúcida en dos tonos',

  'Scallop Trim Lace': 'Encaje festoneado de borde',
  'Dual-tone scalloped trim lace ribbon':
    'Cinta de encaje festoneada en dos tonos',

  'Scallop Lace': 'Encaje festoneado',
  'Dual-tone classic scallop lace ribbon':
    'Cinta de encaje festoneada clásica en dos tonos',

  'Ornate Scallop': 'Festoneado ornamentado',
  'Dual-tone ornate scalloped lace ribbon':
    'Cinta de encaje festoneada ornamentada en dos tonos',

  'Simple Lace': 'Encaje simple',
  'Dual-tone clean simple lace trim ribbon':
    'Cinta de encaje simple y limpia en dos tonos',

  'Decorative Rope': 'Cuerda decorativa',
  'Dual-tone braided decorative cord ribbon':
    'Cinta de cordón decorativo trenzado en dos tonos',

  'Rose Trim': 'Encaje de rosas',
  'Dual-tone rose floral lace trim ribbon':
    'Cinta de encaje floral de rosas en dos tonos',

  'Standard Lace 1': 'Encaje estándar 1',
  'Detailed eyelet ribbon lace trim':
    'Encaje en cinta detallado con patrón de ojales',

  'Standard Lace 2': 'Encaje estándar 2',
  'Wide floral scallop ribbon lace':
    'Encaje en cinta ancho festoneado con flores',

  'Standard Lace 3': 'Encaje estándar 3',
  'Fine scalloped border ribbon lace':
    'Encaje en cinta con borde festoneado fino',

  'Standard Lace 4': 'Encaje estándar 4',
  'Ornate embroidery ribbon lace':
    'Encaje en cinta con bordado ornamentado',

  'Standard Lace 5': 'Encaje estándar 5',
  'Delicate frill border ribbon lace':
    'Encaje en cinta con borde de volantes delicado',

  'Standard Lace 6': 'Encaje estándar 6',
  'Layered crochet ribbon lace':
    'Encaje en cinta de ganchillo por capas',

  'Classic Lace': 'Encaje clásico',
  'Classic frilled ribbon lace':
    'Encaje en cinta clásico con volantes',

  Bloodstain: 'Manchas de sangre',
  'Multi-tip directional splatter and bloodstain spray':
    'Salpicadura direccional y aerosol de manchas de sangre de varias puntas',

  Cherry: 'Pétalos de cerezo',
  'Dual-tone fluttering cherry blossom petals':
    'Pétalos de cerezo revoloteando en dos tonos',

  Feather: 'Difuminado',
  'Multi-tip floating feathers with gentle spray scatter':
    'Plumas flotantes de varias puntas con dispersión de aerosol suave',

  Roses: 'Rosas',
  'Multi-tip dual-tone blooming roses scatter':
    'Rosas en flor de varias puntas y dos tonos, dispersas',

  // ===========================================================================
  // 6. Surface Texture Library, Gradient Presets, Pressure Curve & Font Labels
  // ===========================================================================
  'Linen Canvas': 'Lienzo de lino',
  'High-DPI woven primed Belgian linen with spun fibers & slubs':
    'Lino belga imprimado y tejido de alta resolución, con fibras hiladas y motas',

  'Coarse Burlap': 'Arpillera gruesa',
  'Heavy twisted-yarn rustic canvas weave with deep valleys':
    'Tejido rústico de hilo grueso retorcido con valles profundos',

  'Fine Cotton': 'Lienzo de algodón fino',
  'Smooth tight-weave primed cotton duck with gesso micro-tooth':
    'Lona de algodón imprimada de tejido apretado con microdiente de yeso',

  'Cold-Press Paper': 'Papel prensado en frío',
  'Domed cotton fibers with granulating micro-valleys':
    'Fibras de algodón abombadas con microvalles que retienen el pigmento',

  'Rough Pastel': 'Papel pastel rugoso',
  'Toothy laid charcoal and pastel paper with crisp ridges':
    'Papel verjurado con diente para carbón y pastel, de crestas nítidas',
  'Toothy laid charcoal and pastel paper with organic hand-drifted ribs':
    'Papel verjurado con diente para carbón y pastel, con costillas orgánicas hechas a mano',

  'Gesso Board': 'Tablero de yeso',
  'Cross-brushed primed wood panel with fine bristle striations':
    'Panel de madera imprimado a pincel cruzado con finas estrías de cerda',

  'Stipple Grain': 'Grano punteado',
  'Organic high-DPI mineral & fine film grain':
    'Grano mineral y fílmico fino de alta resolución, de aspecto orgánico',

  'Sketch Tooth': 'Papel de boceto',
  'Natural dual-scale cold-press cotton graphite drawing paper':
    'Papel de dibujo de algodón prensado en frío con diente natural de doble escala',

  'Sanded Pastel': 'Papel pastel lijado',
  'Fine mineral-grit sanded chalk and pastel board with crisp micro-peaks':
    'Tablero lijado con grano mineral fino para tiza y pastel, de microcrestas nítidas',

  'Portrait Linen': 'Lino de retrato',
  'Tight classical portrait linen with organic hand-loomed weave':
    'Lino clásico de retrato de tejido apretado y trama hecha a mano',

  'Primed Panel': 'Panel de madera imprimado',
  'Gessoed vertical wood painting panel with subtle luminous grain':
    'Panel de madera vertical con yeso y sutil grano luminoso',

  'Surface Texture': 'Textura de superficie',

  // Gradient Presets
  'FG to BG': 'Color frontal a fondo',
  'FG to Clear': 'Color frontal a transparente',
  Sunset: 'Atardecer',
  Chrome: 'Cromo',
  Spectrum: 'Espectro',

  // Pressure Curve Preset Labels
  'G-Pen S-Curve': 'Pluma G, curva en S',
  'Soft Touch': 'Toque suave',
  'Firm Nib': 'Punta firme',
  'Steep Threshold': 'Umbral pronunciado',

  // Text Font Preset Labels
  'Sans Clean': 'Sans limpia (estándar)',
  'Segoe UI / System': 'Segoe UI / sistema',
  'Arial / Helvetica': 'Arial / Helvetica',
  'Georgia Serif': 'Georgia serif',
  'Manga / Comic': 'Manga y cómic',
  'Impact (SFX)': 'Impact (efectos de sonido)',
  Monospace: 'Monoespaciada',
  'Japanese Gothic (游ゴシック)': 'Gótica japonesa (Yu Gothic)',
  'Japanese Mincho (游明朝)': 'Mincho japonesa (Yu Mincho)',
  'Japanese UI Sans (BIZ UDゴシック)': 'Sans de interfaz japonesa (BIZ UD)',
  'Japanese Manga (明朝・縦書き)': 'Manga japonés (Mincho vertical)',

  // ===========================================================================
  // 7. Sub-Tool List, Groups, Drag & Drop, Context Menus & Shortcuts
  // ===========================================================================
  'Sub Tool': 'Subherramienta',
  'Sub Tool Group': 'Grupo de subherramientas',
  'Sub Tool Shortcut': 'Atajo de subherramienta',
  'Sub Tool options for {name} (move group, shortcut, export)':
    'Opciones de subherramienta para {name} (mover de grupo, atajo, exportar)',
  '+ Add Sub Tools': '+ Añadir subherramientas',
  '+ Create New Group': '+ Crear grupo nuevo',
  'New Group': 'Grupo nuevo',
  'New Group with Brush...': 'Grupo nuevo con pincel...',
  'Custom Group {n}': 'Grupo personalizado {n}',
  'Create Custom Sub Tool Group': 'Crear grupo de subherramientas personalizado',
  'Create Custom Sub Tool Group (click or Ctrl+drag any brush here)':
    'Crear grupo de subherramientas personalizado (haz clic o arrastra un pincel aquí con Ctrl)',
  'Created Sub Tool group "{name}"': 'Se creó el grupo de subherramientas “{name}”',
  'Created "{group}" with "{brush}"': 'Se creó “{group}” con “{brush}”',
  'Rename Group': 'Renombrar grupo',
  'Delete Group': 'Eliminar grupo',
  'Delete Sub Tool Group': 'Eliminar grupo de subherramientas',
  'Delete custom group "{name}"?': '¿Eliminar el grupo personalizado “{name}”?',
  'Deleted group "{name}"': 'Grupo “{name}” eliminado',
  'This removes the empty custom Sub Tool group.':
    'Esto elimina el grupo de subherramientas personalizado vacío.',
  'Its 1 sub tool will safely return to their default sections.':
    'Su 1 subherramienta volverá sin riesgo a su sección original.',
  'Its {count} sub tools will safely return to their default sections.':
    'Sus {count} subherramientas volverán sin riesgo a sus secciones originales.',
  'Delete Group and Brushes':
    'Eliminar grupo y pinceles',
  'Delete group "{name}" together with its brushes ({count})?':
    '¿Eliminar el grupo “{name}” junto con sus pinceles ({count})?',
  'This permanently removes the brushes from your library and cannot be undone. Default brushes return to their sections.':
    'Los pinceles se quitarán de forma permanente de la biblioteca y no se podrá deshacer. Los pinceles predeterminados vuelven a sus secciones.',
  'Its brushes are kept, and imported ones move to "Imported". To remove them too, use "Delete Group and Brushes".':
    'Sus pinceles se conservan y los importados pasan a “Importados”. Para quitarlos también, usa “Eliminar grupo y pinceles”.',
  'Delete All Imported Brushes':
    'Eliminar todos los pinceles importados',
  'Delete all brushes in "Imported" ({count})?':
    '¿Eliminar todos los pinceles de “Importados” ({count})?',
  'This permanently removes them from your library and cannot be undone. Brushes in other groups are not affected.':
    'Se quitarán de forma permanente de la biblioteca y no se podrá deshacer. Los pinceles de otros grupos no se ven afectados.',
  'Deleted brushes: {count}':
    'Pinceles eliminados: {count}',
  'Cancel creating group': 'Cancelar la creación del grupo',
  'Group Shortcut': 'Atajo del grupo',
  'Group Tag Color': 'Color de etiqueta del grupo',
  'Group shortcut: {shortcut}': 'Atajo del grupo: {shortcut}',
  'Group: {name}': 'Grupo: {name}',
  'Tag:': 'Etiqueta:',
  'Color {label}': 'Color: {label}',
  'Move Group Left': 'Mover grupo a la izquierda',
  'Move Group Right': 'Mover grupo a la derecha',
  'Move to Sub Tool Group': 'Mover a grupo de subherramientas',
  'Move to {group}': 'Mover a “{group}”',
  'Moved "{name}" to "{group}"': 'Se movió “{name}” a “{group}”',
  'Return to Default Section': 'Volver a la sección original',
  'Returned "{name}" to default section': '“{name}” volvió a su sección original',
  'Add or manage brushes in "{name}"': 'Añadir o gestionar pinceles en “{name}”',
  'Assign brushes to “{name}”': 'Asignar pinceles a “{name}”',
  'Ctrl+drag any brush here or add sub tools':
    'Arrastra con Ctrl un pincel aquí o añade subherramientas',
  'Ctrl+drag any brush here to add to {label}':
    'Arrastra con Ctrl un pincel aquí para añadirlo a {label}',
  'Show all Sub Tool groups': 'Mostrar todos los grupos de subherramientas',
  'Show all Decoration sub tools': 'Mostrar todas las subherramientas de decoración',
  '{label} sub tools — Ctrl+drag any brush here to move it into {label}':
    'Subherramientas de {label}: arrastra con Ctrl un pincel aquí para moverlo a {label}',
  '{label} decoration brushes — Ctrl+drag any brush here to move it into {label}':
    'Pinceles de decoración de {label}: arrastra con Ctrl un pincel aquí para moverlo a {label}',
  'Imported & custom brushes — Ctrl+drag any brush here to move it into Imported':
    'Pinceles importados y personalizados: arrastra con Ctrl un pincel aquí para moverlo a Importados',
  '{name} (double-click to rename, right-click for options)':
    '{name} (doble clic para renombrar, clic derecho para opciones)',
  '{name}{shortcut} — Ctrl+drag brushes here or right-click for options':
    '{name}{shortcut}: arrastra con Ctrl pinceles aquí o haz clic derecho para opciones',
  '{name} — {desc}{shortcut} · Ctrl+drag to move or reorder':
    '{name}: {desc}{shortcut} · Ctrl+arrastrar para mover o reordenar',
  '{name}{shortcut} · Ctrl+drag to move or reorder':
    '{name}{shortcut} · Ctrl+arrastrar para mover o reordenar',
  'Reorder (before)': 'Reordenar (antes)',
  'Reorder (after)': 'Reordenar (después)',
  '{badge} brush': 'Pincel {badge}',
  'Options for "{name}"': 'Opciones de “{name}”',
  'Options for {name}': 'Opciones de {name}',
  'Create New Brush in Brush Studio': 'Crear un pincel nuevo en el Estudio de pinceles',
  'Edit Active Brush in Brush Studio': 'Editar el pincel activo en el Estudio de pinceles',
  'Edit in Brush Studio': 'Editar en el Estudio de pinceles',
  'Open Brush Studio': 'Abrir el Estudio de pinceles',
  'Open Full Brush Studio': 'Abrir el Estudio de pinceles completo',
  'New Natural Brush': 'Pincel de medios realistas nuevo',
  'New Decoration Brush': 'Pincel de decoración nuevo',
  'Custom Brush': 'Pincel personalizado',
  '{name} Copy': 'Copia de {name}',
  'Duplicate Active Brush': 'Duplicar el pincel activo',
  'Reset Brush to Default': 'Restablecer el pincel a los valores predeterminados',
  'Reset Active Brush to Default': 'Restablecer el pincel activo a los valores predeterminados',
  'Reset brush to default': 'Restablecer el pincel a los valores predeterminados',
  'Brush reset to default': 'Pincel restablecido a los valores predeterminados',
  'Delete Brush': 'Eliminar pincel',
  'Are you sure you want to delete this brush?': '¿Seguro que quieres eliminar este pincel?',
  'This permanently removes the brush from your library and cannot be undone.':
    'El pincel se quitará de forma permanente de la biblioteca y no se podrá deshacer.',
  'Delete Selected Brushes': 'Eliminar pinceles seleccionados',
  'Delete the selected brushes ({count})?': '¿Eliminar los pinceles seleccionados ({count})?',
  'Your own and imported brushes ({count}) are removed permanently. This cannot be undone.':
    'Los pinceles propios e importados ({count}) se eliminan de forma permanente. No se puede deshacer.',
  'Selected: {count}': 'Seleccionados: {count}',
  'Cancel Brush Selection (Esc)': 'Cancelar la selección de pinceles (Esc)',
  'Select Several Brushes': 'Seleccionar varios pinceles',
  'Ctrl+click or Shift+click brushes to select several':
    'Ctrl+clic o Mayús+clic en los pinceles para seleccionar varios',
  "Don't ask again until Ink Studio is restarted": 'No volver a preguntar hasta reiniciar Ink Studio',
  'Never ask again (can be turned back on in Settings)':
    'No volver a preguntar nunca (se puede reactivar en Ajustes)',
  'Import Brush': 'Importar pincel',
  'Import Brush...': 'Importar pincel...',
  'Import Brush (.inkb, .sut, .sutg)': 'Importar pincel (.inkb, .sut, .sutg)',
  'Drop .inkb / .sut / .sutg': 'Suelta un .inkb / .sut / .sutg',
  'Importing...': 'Importando...',
  'Import failed': 'Error de importación',
  'Brush Import Failed': 'Error al importar el pincel',
  'Failed to import brush file.': 'No se pudo importar el archivo de pincel.',
  'Import warning': 'Aviso de importación',
  'Imported custom brush': 'Pincel personalizado importado',
  'Imported "{name}"': 'Se importó “{name}”',
  'Imported brush "{name}"': 'Pincel "{name}" importado',
  'No brushes were found in this file.': 'No se encontraron pinceles en este archivo.',
  'Imported {count} brushes into "{group}"': '{count} pinceles importados en "{group}"',
  'Imported {count} brushes into "{group}" ({skipped} other tools skipped)':
    '{count} pinceles importados en "{group}" (se omitieron {skipped} herramientas de otro tipo)',
  'Imported "{name}" into "{group}"': 'Se importó “{name}” en “{group}”',
  'Imported "{name}" (Notice: {notice})': 'Se importó «{name}» (aviso: {notice})',
  'Imported "{name}" with {count} CSP import notices':
    'Se importó “{name}” con {count} avisos de importación de CSP',
  'Imported "{name}" with {count} CSP import notices — check inspector':
    'Se importó «{name}» con {count} avisos de importación de CSP: revisa el inspector',
  '1 CSP import notice': '1 aviso de importación de CSP',
  '{count} CSP import notices': '{count} avisos de importación de CSP',
  'CSP Import Notices ({count})': 'Avisos de importación de CSP ({count})',
  'Export (.inkb)': 'Exportar (.inkb)',
  'Export .inkb': 'Exportar .inkb',
  'Export Brush (.inkb)': 'Exportar pincel (.inkb)',
  'Export Active Brush (.inkb)': 'Exportar el pincel activo (.inkb)',
  'Exported {fileName}': 'Se exportó {fileName}',
  'Export failed': 'Error de exportación',
  'Brush Export Failed': 'Error al exportar el pincel',
  'Failed to export brush.': 'No se pudo exportar el pincel.',
  'Saved brush "{fileName}"': 'Se guardó el pincel “{fileName}”',
  'Saved preset "{name}"': 'Se guardó el preajuste “{name}”',

  // Sub-Tool Shortcut Modal
  'Set Shortcut...': 'Definir atajo...',
  'Set Shortcut for {target}': 'Definir atajo para {target}',
  'Close shortcut recorder': 'Cerrar el grabador de atajos',
  'Current:': 'Actual:',
  'Press any key combination...': 'Pulsa cualquier combinación de teclas...',
  'Supports Ctrl, {osKey}, Shift, Alt · Esc to cancel':
    'Compatible con Ctrl, {osKey}, Shift y Alt · Esc para cancelar',
  '+ {osKey} Key': '+ tecla {osKey}',
  '+ {osKey} Key (Active)': '+ tecla {osKey} (activa)',
  'Toggle {osKey} key modifier for the next key press':
    'Activa o desactiva la tecla modificadora {osKey} para la siguiente pulsación',
  '{shortcut} is already assigned to {targets}. Replace it?':
    '{shortcut} ya está asignado a {targets}. ¿Reemplazarlo?',
  Replace: 'Reemplazar',
  'Clear Shortcut': 'Quitar atajo',
  'Shortcut assigned: {shortcut}': 'Atajo asignado: {shortcut}',
  'Shortcut cleared': 'Atajo eliminado',
  'Shortcut: {shortcut}': 'Atajo: {shortcut}',

  // ===========================================================================
  // 8. Quick Brush Panel & Settings
  // ===========================================================================
  'Quick Brush Panel': 'Panel de pinceles rápidos',
  'Quick-Access Brush Panel': 'Panel de acceso rápido a pinceles',
  'Quick Brush Panel Settings': 'Ajustes del panel de pinceles rápidos',
  'Quick-Access Brush Panel Settings': 'Ajustes del panel de pinceles de acceso rápido',
  'Close Quick Brush Settings': 'Cerrar los ajustes de pinceles rápidos',
  'Show Quick-Access Brush Panel (Shift+B)': 'Mostrar el panel de pinceles de acceso rápido (Shift+B)',
  'Hide Quick-Access Brush Panel (Shift+B)': 'Ocultar el panel de pinceles de acceso rápido (Shift+B)',
  'Hide Quick Brush Panel': 'Ocultar el panel de pinceles rápidos',
  'Hide Quick Brush Panel (Shift+B)': 'Ocultar el panel de pinceles rápidos (Shift+B)',
  'Quick Brush Panel hidden (Shift+B to reopen)':
    'Panel de pinceles rápidos oculto (Shift+B para volver a abrirlo)',
  'Lock Quick Brush Panel': 'Bloquear el panel de pinceles rápidos',
  'Unlock Quick Brush Panel': 'Desbloquear el panel de pinceles rápidos',
  'Quick Brush Panel locked': 'Panel de pinceles rápidos bloqueado',
  'Quick Brush Panel unlocked': 'Panel de pinceles rápidos desbloqueado',
  'Lock Panel Position & Brushes': 'Bloquear la posición del panel y los pinceles',
  'Lock position & brush list': 'Bloquear la posición y la lista de pinceles',
  'Panel locked — unlock to drag or flip orientation':
    'Panel bloqueado: desbloquéalo para arrastrarlo o cambiar la orientación',
  'Drag to move panel • Double-click to flip Vertical / Horizontal':
    'Arrastra para mover el panel • Doble clic para alternar vertical y horizontal',
  'Panel Settings': 'Ajustes del panel',
  'Panel Label': 'Etiqueta del panel',
  'Panel Opacity': 'Opacidad del panel',
  'Show panel label (horizontal)': 'Mostrar la etiqueta del panel (en horizontal)',
  'Show brush names': 'Mostrar los nombres de los pinceles',
  'Category color accents': 'Acentos de color por categoría',
  'Show Hide/Show UI button on bar': 'Mostrar el botón de ocultar y mostrar la interfaz en la barra',
  'Keep visible when UI hidden (Tab)': 'Mantener visible cuando la interfaz está oculta (Tab)',
  'Stay on canvas when all palettes are hidden':
    'Permanecer en el lienzo cuando todas las paletas están ocultas',
  'Show All Palettes': 'Mostrar todas las paletas',
  'Show All Palettes (Tab)': 'Mostrar todas las paletas (Tab)',
  'Hide All Other Palettes': 'Ocultar todas las demás paletas',
  'Hide All Other Palettes (Tab)': 'Ocultar todas las demás paletas (Tab)',
  'Snap to Edge': 'Ajustar al borde',
  'Reset Panel': 'Restablecer el panel',
  'Quick Brush Panel reset to defaults': 'Panel de pinceles rápidos restablecido a los valores predeterminados',
  Orientation: 'Orientación',
  'Tile Size': 'Tamaño de la miniatura',
  'Preview Style': 'Estilo de la vista previa',
  'Stroke Curve': 'Curva del trazo',
  'Pinned ({count})': 'Fijados ({count})',
  'Brushes ({count})': 'Pinceles ({count})',
  'Add Active': 'Añadir el activo',
  'Active Pinned': 'El activo ya está fijado',
  '+ Pin Eraser': '+ Fijar el borrador',
  'Eraser Pinned': 'Borrador fijado',
  'Clear all pinned brushes': 'Quitar todos los pinceles fijados',
  'No brushes pinned yet. Pick any brush below or click the star in Sub Tool.':
    'Todavía no hay pinceles fijados. Elige uno abajo o haz clic en la estrella de Subherramienta.',
  'Add brushes to Quick-Access Brush Panel': 'Añadir pinceles al panel de pinceles de acceso rápido',
  'Add {name} to Quick Brush Panel': 'Añadir {name} al panel de pinceles rápidos',
  'Added "{name}" to Quick Brush Panel': 'Se añadió “{name}” al panel de pinceles rápidos',
  'Added "{name}" to Quick Brushes': 'Se añadió “{name}” a los pinceles rápidos',
  '"{name}" is already in Quick Brushes': '“{name}” ya está en los pinceles rápidos',
  'Pin to Quick Brushes': 'Fijar en los pinceles rápidos',
  '+ Pin to Quick Brushes': '+ Fijar en los pinceles rápidos',
  'Unpin from Quick Brushes': 'Quitar de los pinceles rápidos',
  'Remove from Quick Brushes': 'Quitar de los pinceles rápidos',
  'Remove from Panel': 'Quitar del panel',
  'Remove {name}': 'Quitar {name}',
  'Remove {name} from Quick Brush Panel': 'Quitar {name} del panel de pinceles rápidos',
  'Remove {name} from Quick Brushes': 'Quitar {name} de los pinceles rápidos',
  'Removed "{name}" from Quick Brush Panel': 'Se quitó “{name}” del panel de pinceles rápidos',
  'Removed "{name}" from Quick Brushes': 'Se quitó “{name}” de los pinceles rápidos',
  'Manage Brushes...': 'Gestionar pinceles...',
  'Search brushes...': 'Buscar pinceles...',
  'Search brushes to add...': 'Buscar pinceles para añadir...',
  'Search brush presets': 'Buscar preajustes de pinceles',
  'No matching brushes': 'No hay pinceles que coincidan',
  'Move Up': 'Subir',
  'Move Down': 'Bajar',
  'Move Left': 'Mover a la izquierda',
  'Move Right': 'Mover a la derecha',
  'Move earlier': 'Mover antes',
  'Move later': 'Mover después',

  // ===========================================================================
  // 9. Brush Size Palette, Floating Brush Pill, Pressure Curve & Pigment Blend
  // ===========================================================================
  'Brush Size': 'Tamaño del pincel',
  'Brush size [{name}]': 'Tamaño del pincel [{name}]',
  'Brush Size Options': 'Opciones del tamaño del pincel',
  'Current: {size} px': 'Actual: {size} px',
  'Reset Size to Default': 'Restablecer el tamaño al valor predeterminado',
  'Brush Size ([ / ]): {size}px': 'Tamaño del pincel ([ / ]): {size}px',
  'Brush Size: {size}px (Drag · Shift for fine · Double-click to reset)':
    'Tamaño del pincel: {size}px (arrastra · Shift para ajuste fino · doble clic para restablecer)',
  'Opacity: {pct}% (Drag · Shift for fine · Double-click to reset)':
    'Opacidad: {pct}% (arrastra · Shift para ajuste fino · doble clic para restablecer)',
  'Strength: {pct}% (Drag · Shift for fine · Double-click to reset)':
    'Intensidad: {pct}% (arrastra · Shift para ajuste fino · doble clic para restablecer)',
  'Active Color (Click to swap Primary/Secondary)':
    'Color activo (clic para intercambiar el primario y el secundario)',
  'Swap Primary and Secondary Colors': 'Intercambiar el color primario y el secundario',
  'Paint with Transparent Ink (C)': 'Pintar con tinta transparente (efecto borrador) (C)',
  'Erase Ink': 'Tinta transparente',
  'Color On': 'Color de pintura',

  // Pressure Curve Editor
  'Global Pen Pressure Curve': 'Curva global de presión del lápiz',
  'Output Y / Input X': 'Salida Y / entrada X',
  'Input 0%': 'Entrada 0%',
  'In {inPct}% -> Out {outPct}%': 'Entrada {inPct}% → salida {outPct}%',
  'Live Stylus Test Strip': 'Franja de prueba en vivo del lápiz',
  'Clear test strip': 'Limpiar la franja de prueba',
  'Draw with pen (or drag left-to-right with mouse) to test size & opacity':
    'Dibuja con el lápiz (o arrastra con el ratón de izquierda a derecha) para probar el tamaño y la opacidad',
  'Click curve to add point, drag to adjust, double-click interior point to remove':
    'Haz clic en la curva para añadir un punto, arrastra para ajustarlo y haz doble clic en un punto intermedio para quitarlo',

  // Pigment Blend Control
  'Color Blending': 'Modo de mezcla de color',
  Blending: 'Mezcla',
  'Pigment Strength': 'Intensidad del pigmento',
  Pigment: 'Pigmento',
  Regular: 'RGB normal',
  'Blue + Yellow': 'Azul + amarillo',
  'Navy + White': 'Azul marino + blanco',
  'Crimson + Yellow': 'Carmesí + amarillo',
  'FG + BG': 'Color frontal + fondo',
  '{pair} (Pigment {pct}%) — Click to cycle preview colors':
    '{pair} (pigmento {pct}%): clic para cambiar los colores de la vista previa',
  '{pair} (Regular RGB) — Click to cycle preview colors':
    '{pair} (RGB normal): clic para cambiar los colores de la vista previa',

  // ===========================================================================
  // 10. Brush Studio Modal, Scratchpad, Primary & Secondary Tabs
  // ===========================================================================
  'Brush Studio': 'Estudio de pinceles',
  'Brush Studio — {name}': 'Estudio de pinceles — {name}',
  'Brush Studio Sections': 'Secciones del Estudio de pinceles',
  'Close Brush Studio (Esc)': 'Cerrar el Estudio de pinceles (Esc)',
  'Shape & Bristles': 'Forma y cerda',
  'Stroke & Taper': 'Trazo y estrechamiento',
  'Texture & Grain': 'Textura y grano',
  'Dual Brush': 'Pincel dual',
  'Impasto & Wet': 'Empaste y humedad',
  'Sensor Matrix': 'Matriz de sensores',
  'About & Presets': 'Información y preajustes',
  'Save New': 'Guardar nuevo',
  'Save New Preset': 'Guardar como preajuste nuevo',
  'Reset All Brush Settings': 'Restablecer todos los ajustes del pincel',

  // Scratchpad
  'Sumi Ink': 'Tinta sumi',
  'Prussian Blue': 'Azul de Prusia',
  'Vermilion Red': 'Rojo bermellón',
  'Cadmium Yellow': 'Amarillo cadmio',
  'Ultramarine Violet': 'Violeta ultramar',
  'Paper White Surface': 'Superficie de papel blanco',
  'Mid-Grey Surface': 'Superficie gris medio',
  'Dark Studio Surface': 'Superficie oscura',
  'Scratchpad Surface': 'Superficie de pruebas',
  Grey: 'Gris',
  'Test ink: {label}': 'Tinta de prueba: {label}',
  'Use active foreground color': 'Usar el color frontal activo',
  'Active foreground ink ({color})': 'Tinta frontal activa ({color})',
  'Clear Scratchpad': 'Limpiar la superficie de pruebas',
  'Wash dirty pigment off bristles': 'Lavar el pigmento sucio de la cerda',
  Clean: 'Lavar',
  '{surface} — Draw & overlap strokes': '{surface}: dibuja y superpone trazos para probar',
  '{pct}% spc': 'Espaciado {pct}%',
  '{pct}% load': 'Carga {pct}%',

  // Primary Tabs — Shape & Bristles
  'Engine & Tip Profile': 'Motor y perfil de punta',
  'Render Mode': 'Modo de renderizado',
  Stamp: 'Sello',
  'Bristle Ribbon': 'Cinta de cerda',
  'Bristle Hybrid': 'Cerda híbrida',
  'Primary Tip Shape': 'Forma de la punta principal',
  'Upload Tip': 'Cargar punta',
  'Use Rake Tip': 'Usar punta de rastrillo',
  'Multi-Tip Atlas': 'Atlas de varias puntas',
  'Combine up to 16 sequential or random tip shapes':
    'Combina hasta 16 formas de punta en secuencia o al azar',
  '{count} tips': '{count} puntas',
  'Add Tip': 'Añadir punta',
  'Sub-Tip Order': 'Orden de las subpuntas',
  Sequential: 'Secuencial',
  'Remove sub-tip {n}': 'Quitar la subpunta {n}',
  'Bristle Architecture': 'Arquitectura de la cerda',
  '{count} strands': '{count} hebras',
  'Brush Tip Profile': 'Perfil de la punta del pincel',
  Round: 'Redondo',
  Flat: 'Plano',
  Filbert: 'Filbert',
  Rake: 'Rastrillo',
  'Bristle Count': 'Número de cerdas',
  'Bristle Clumping': 'Agrupamiento de la cerda',
  Stiffness: 'Rigidez',
  'Pressure / Tilt Splay': 'Apertura por presión e inclinación',
  'Strand Irregularity': 'Irregularidad de las hebras',
  'Tip Geometry & Orientation': 'Geometría y orientación de la punta',
  'Thickness (Aspect)': 'Grosor (relación de aspecto)',
  'Thickness Axis': 'Eje del grosor',
  'Tip Angle': 'Ángulo de la punta',
  Tip: 'Punta',
  '{label} active': '{label} (activo)',
  'Angle Dynamics': 'Dinámica del ángulo',
  'This brush rotates': 'Rotar el cursor del pincel',
  'Rotate the brush cursor preview to track brush direction':
    'Gira la vista previa del cursor del pincel para seguir la dirección del trazo',
  'Rotate the brush cursor silhouette as you move to track brush direction':
    'Gira la silueta del cursor del pincel al moverte para seguir la dirección del trazo',
  'Flip Horizontal': 'Voltear horizontalmente',
  'Flip Vertical': 'Voltear verticalmente',
  'Flip H': 'Voltear H',
  'Flip V': 'Voltear V',
  'Blend Tips': 'Mezcla de puntas',

  // Primary Tabs — Stroke & Taper
  'Stroke Path & Smoothing': 'Trayectoria y suavizado del trazo',
  'Gap (Spacing)': 'Separación (espaciado)',
  'Brush Density': 'Densidad del pincel',
  'Adjust by Gap': 'Ajustar según la separación',
  'Streamline / Stabilization': 'Estabilización del trazo',
  'Post-Correction': 'Corrección posterior',
  'Sharp Angles': 'Ángulos agudos',
  'Preserve crisp corners instead of rounding':
    'Conserva las esquinas nítidas en lugar de redondearlas',
  'Bezier Smoothing': 'Suavizado Bézier',
  'Anti-Aliasing': 'Suavizado de bordes',
  'Anti-aliasing': 'Suavizado de bordes',
  'Anti-Alias': 'Suavizado de bordes',
  Weak: 'Débil',
  Med: 'Media',
  Strong: 'Fuerte',
  'Taper In & Taper Out': 'Entrada y salida',
  'Enable Taper In': 'Activar la entrada',
  'Taper In Length': 'Longitud de la entrada',
  'Start Sharpness': 'Nitidez del inicio',
  'Enable Taper Out': 'Activar la salida',
  'Taper Out Length': 'Longitud de la salida',
  'End Sharpness': 'Nitidez del final',
  'Taper In': 'Entrada',
  'Taper Out': 'Salida',
  'Taper Length': 'Longitud de entrada y salida',
  'Affect Size': 'Afectar al tamaño',
  'Affect Density / Opacity': 'Afectar a la densidad y la opacidad',
  'Affect Paint Load (Dry Tail)': 'Afectar a la carga de pintura (cola seca)',
  'Spraying Effect': 'Efecto de pulverización',
  'Particle Size': 'Tamaño de partícula',
  'Spray Density': 'Densidad de la pulverización',
  Spray: 'Pulverizar',

  // Primary Tabs — Texture & Grain
  'Surface Texture Library': 'Biblioteca de texturas de superficie',
  '512 × 512 seamless grain': 'Grano continuo de 512 × 512',
  '1024 × 1024 seamless grain': 'Grano continuo de 1024 × 1024',
  'Upload PNG': 'Cargar PNG',
  'Grain & Paper Physics': 'Física del grano y el papel',
  'Grain Depth / Intensity': 'Profundidad e intensidad del grano',
  'Texture Scale': 'Escala de la textura',
  'Texture Mode': 'Modo de textura',
  'Texture Blend Mode': 'Modo de fusión de la textura',
  'Spatial Grain Mapping': 'Mapeo espacial del grano',
  Fixed: 'Fijo al lienzo',
  'Dry-Brush Valley Cutoff': 'Corte de valles a pincel seco',
  'Valley Penetration Curve': 'Curva de penetración en los valles',
  'Invert Texture': 'Invertir la textura',

  // Primary Tabs — Dual Brush
  'Dual Brush Compositing': 'Composición del pincel dual',
  'Modulate primary tip with a secondary tip shape':
    'Modula la punta principal con una forma de punta secundaria',
  'Enable Dual Brush': 'Activar el pincel dual',
  'Composite Blend Mode': 'Modo de fusión de la composición',
  'Dual Tip': 'Punta secundaria',
  'Import PNG/WebP': 'Importar PNG/WebP',
  'Dual Scale': 'Escala del pincel dual',
  'Dual Spacing': 'Espaciado del pincel dual',
  'Dual Scatter': 'Dispersión del pincel dual',
  'Dual Angle': 'Ángulo del pincel dual',
  'Secondary Dual Grain': 'Grano secundario del pincel dual',
  'Dual Grain Depth': 'Profundidad del grano del pincel dual',

  // Secondary Tabs — Natural Paint & Mixing
  'Natural Paint Engine': 'Motor de medios realistas',
  'Per-bristle pigment mixing, load capacity & dry-brush':
    'Mezcla de pigmento por cerda, capacidad de carga y pincel seco',
  'Enable Natural Paint & Wet Mixing': 'Activar medios realistas y mezcla húmeda',
  'Mixing Mode': 'Modo de mezcla',
  'Pigment & Reservoir Physics': 'Física del pigmento y el depósito',
  'Paint Load': 'Carga de pintura',
  'Wetness / Pickup': 'Humedad y recogida de color',
  'Depletion Rate': 'Velocidad de agotamiento',
  Viscosity: 'Viscosidad',
  'Charge per Pressure': 'Recarga según la presión',
  'Per-Bristle Spatial Mixing': 'Mezcla espacial por cerda',
  'Each bristle picks up & drags local canvas color streaks':
    'Cada cerda recoge y arrastra el color del lienzo, creando trazos multicolor realistas',
  'Auto-Clean After Stroke': 'Lavar el pincel después de cada trazo',
  'Off keeps picked-up pigment on bristles across strokes':
    'Si está desactivado, el pigmento recogido se mantiene en la cerda entre trazos',
  'Optical Blend Blur': 'Desenfoque de mezcla óptica',
  'Isotropic smoothing on picked-up canvas color':
    'Suavizado isotrópico del color recogido del lienzo',
  'Optical Blur': 'Desenfoque óptico',
  'Blur Strength': 'Intensidad del desenfoque',
  'Blending & Mixing': 'Mezcla y combinación',
  'Color Mixing': 'Mezcla de colores',
  'Amount of Paint': 'Cantidad de pintura',
  'Density of Paint': 'Densidad de la pintura',
  'Color Stretch': 'Arrastre de color',

  // Secondary Tabs — Impasto & Wet Edge
  '3D Impasto Relief': 'Relieve de empaste 3D',
  'Real-time paint heightmap with directional lighting & sheen':
    'Mapa de altura de la pintura en tiempo real con luz direccional y brillo',
  'Enable 3D Impasto Relief': 'Activar el relieve de empaste 3D',
  'Impasto Depth': 'Profundidad del empaste',
  'Bristle Groove Relief': 'Relieve de los surcos de la cerda',
  'Edge Ridge Buildup': 'Acumulación de crestas en el borde',
  'Gloss / Oil Sheen': 'Brillo aceitoso',
  'Relief Lighting Contrast': 'Contraste de la iluminación del relieve',
  'Watercolor Wet Edge & Granulation': 'Borde húmedo y granulación de la acuarela',
  'Watercolor Edge': 'Borde de acuarela',
  'Edge Width': 'Ancho del borde',
  'Wet Edge Strength': 'Intensidad del borde húmedo',
  'Wet Edge Radius': 'Radio del borde húmedo',
  'Paper-Valley Granulation': 'Granulación en los valles del papel',

  // Secondary Tabs — Dynamics & Sensor Matrix
  'Sensor-to-Property Matrix': 'Matriz de sensores y propiedades',
  'Flow / Density': 'Flujo y densidad',
  'Bristle Splay': 'Apertura de la cerda',
  'Grain Depth': 'Profundidad del grano',
  Scatter: 'Dispersión',
  'Stylus Pressure': 'Presión del lápiz',
  'Tilt Altitude': 'Inclinación (altitud)',
  'Tilt Azimuth': 'Inclinación (azimut)',
  'Stroke Velocity': 'Velocidad del trazo',
  'Stroke Distance': 'Distancia del trazo',
  'Random Variance': 'Variación aleatoria',
  'Minimum at Zero Pressure': 'Valor mínimo sin presión',
  'Response Curve': 'Curva de respuesta',
  'Stamp & Color Jitter': 'Sello y vibración de color',
  'Size Jitter': 'Vibración del tamaño',
  'Angle Jitter': 'Vibración del ángulo',
  'Roundness Jitter': 'Vibración de la redondez',
  'Flow Jitter': 'Vibración del flujo',
  'Scatter Both Axes': 'Dispersión en ambos ejes',
  'Color Jitter': 'Vibración del color',
  'Enable Color Dynamics': 'Activar la dinámica de color',
  'Hue Jitter': 'Vibración del tono',
  'Saturation Jitter': 'Vibración de la saturación',
  'Lightness Jitter': 'Vibración de la luminosidad',
  'Temperature Jitter': 'Vibración de la temperatura',
  'FG / BG Mix': 'Mezcla de color frontal y fondo',
  'FG/BG': 'Frontal y fondo',

  // Secondary Tabs — About & Presets
  'Brush Identity': 'Identidad del pincel',
  'Brush Name': 'Nombre del pincel',
  Category: 'Categoría',
  Description: 'Descripción',
  "Describe this brush's physical feel, bristle setup, or surface interaction...":
    'Describe la sensación física de este pincel, la configuración de su cerda o cómo interactúa con la superficie...',
  'Preset & File Actions': 'Acciones de preajustes y archivos',

  // Image/Brush Format Errors
  'Failed to read image file.': 'No se pudo leer el archivo de imagen.',
  'Unsupported or corrupted image file.': 'El archivo de imagen no es compatible o está dañado.',
  'Ink Studio Brush': 'Pincel de Ink Studio',
  'Save Brush As': 'Guardar pincel como',
  'Invalid .inkb file: file is empty.': 'Archivo .inkb no válido: el archivo está vacío.',
  'Invalid .inkb file: exceeds 25 MB safety limit.':
    'Archivo .inkb no válido: supera el límite de seguridad de 25 MB.',
  'Invalid .inkb file: unrecognized format header.':
    'Archivo .inkb no válido: no se reconoce la cabecera del formato.',
  'Invalid .inkb file: corrupted archive.':
    'Archivo .inkb no válido: el archivo comprimido está dañado.',
  'Invalid .inkb file: missing or oversized brush.json.':
    'Archivo .inkb no válido: falta brush.json o es demasiado grande.',
  'Invalid .inkb file: payload too large.':
    'Archivo .inkb no válido: los datos son demasiado grandes.',
  'Invalid .inkb file: malformed JSON payload.':
    'Archivo .inkb no válido: los datos JSON tienen un formato incorrecto.',
  'Invalid .inkb file: root must be an object.':
    'Archivo .inkb no válido: la raíz debe ser un objeto.',
  'Unsupported .inkb brush version: {version}':
    'Versión de pincel .inkb no compatible: {version}',
  'Invalid .inkb file: missing brush definition.':
    'Archivo .inkb no válido: falta la definición del pincel.',

  // ===========================================================================
  // 11. Tool Options Bar & Tool Property Inspector (All Tools)
  // ===========================================================================
  'Contextual Tool Options': 'Opciones contextuales de herramienta',
  'Hide Tool Options Bar': 'Ocultar la barra de opciones de herramienta',
  'Hide Tool Options Bar (Window → Tool Options Bar)':
    'Ocultar la barra de opciones de herramienta (Ventana → Barra de opciones de herramienta)',
  'Active Brush: {name} — Click to switch preset':
    'Pincel activo: {name} — clic para cambiar de preajuste',
  'Close brush picker': 'Cerrar el selector de pinceles',
  'Brush Blend Mode': 'Modo de fusión del pincel',
  Studio: 'Estudio',
  Stab: 'Estab',
  Stabilization: 'Estabilización',
  'Steadies the line while you draw. 0 turns it off, except in Pull-String mode (status bar).':
    'Estabiliza la línea mientras dibujas. 0 la desactiva, salvo en el modo Cuerda tensa (barra de estado).',
  Stroke: 'Trazo',
  'Brush Tip': 'Punta del pincel',
  'Texture & Spray': 'Textura y pulverización',
  'Dynamics & Jitter': 'Dinámica y vibración',
  'Pen Pressure': 'Presión del lápiz',
  Pressure: 'Presión',
  'Toggle Stylus Pressure Sensitivity': 'Activar o desactivar la sensibilidad a la presión',
  'Toggle Bézier Stroke Smoothing': 'Activar o desactivar el suavizado Bézier del trazo',
  Curve: 'Curva',
  'Min Width': 'Ancho mínimo',
  'Pressure Curve': 'Curva de presión',
  'Stylus Tilt': 'Inclinación del lápiz',
  'Pen Tilt': 'Inclinación del lápiz',
  Tilt: 'Inclinación',
  'Barrel Twist': 'Giro del barril',
  Twist: 'Giro',
  'Direction of Line': 'Dirección de la línea',
  'Initial Direction': 'Dirección inicial',
  'Direction + Random': 'Dirección + aleatorio',
  Alternate: 'Alterno',
  'Velocity Dynamics': 'Dinámica de la velocidad',
  'Subtract (Valley Fill)': 'Restar (relleno de valles)',
  'Texture Density': 'Densidad de la textura',
  Gap: 'Separación',

  // Blend modes (extra labels in ToolOptionsBar arrays)
  Behind: 'Detrás',
  'Compare Density': 'Densidad comparada',
  Multiply: 'Multiplicar',
  Darken: 'Oscurecer',
  'Color Burn': 'Subexponer color',
  'Linear Burn': 'Subexponer lineal',
  Lighten: 'Aclarar',
  Screen: 'Trama',
  'Add (Glow)': 'Sumar (brillo)',
  'Color Dodge': 'Sobreexponer color',
  Overlay: 'Superponer',
  'Soft Light': 'Luz suave',
  'Hard Light': 'Luz fuerte',
  'Vivid Light': 'Luz viva',
  Difference: 'Diferencia',

  // Fill Tool
  'Fill Method': 'Método de relleno',
  'Bucket Fill': 'Relleno con cubo',
  'Smart Line Fill': 'Relleno inteligente de líneas',
  'All Visible': 'Todo lo visible',
  'Refer All Layers': 'Referir todas las capas',
  'Active Layer': 'Capa activa',
  'Reference Layer': 'Capa de referencia',
  'Enclose and Fill': 'Cerrar y rellenar',
  'Enclose & Fill': 'Cerrar y rellenar',
  'Paint Unfilled Area': 'Pintar las zonas sin rellenar',
  'Paint Unfilled': 'Pintar sin rellenar',
  'Lasso Fill': 'Relleno con lazo',
  'Lasso Erase': 'Borrado con lazo',
  'Draw a lasso around complex line art to fill all closed areas inside without affecting the background':
    'Dibuja un lazo alrededor de un lineart complejo para rellenar todas las zonas cerradas de su interior sin afectar al fondo',
  'Brush over outlines to fill only tiny enclosed unfilled corners and crevices':
    'Pasa el pincel sobre los contornos para rellenar solo las esquinas y rendijas cerradas que quedaron sin rellenar',
  'Draw a freehand shape to fill directly':
    'Dibuja una forma a mano alzada para rellenarla directamente',
  'Draw a freehand shape to erase directly inside the enclosed area':
    'Dibuja una forma a mano alzada para borrar directamente el área interior',
  'Draw a freehand lasso to erase inside the enclosed area':
    'Dibuja un lazo a mano alzada para borrar el área interior',
  'Transparent (Erase)': 'Transparente (borrar)',
  'Draw a closed shape on canvas to fill. Press Esc to cancel.':
    'Dibuja una forma cerrada en el lienzo para rellenarla. Pulsa Esc para cancelar.',
  'Draw a closed shape on canvas to erase. Press Esc to cancel.':
    'Dibuja una forma cerrada en el lienzo para borrarla. Pulsa Esc para cancelar.',
  'Refer Source': 'Origen de la referencia',
  Reference: 'Referencia',
  'Target Area': 'Zona de destino',
  'All Enclosed': 'Todas las zonas cerradas',
  'Unfilled Only': 'Solo las sin rellenar',
  'Area Scaling': 'Escalado de la zona',
  Tol: 'Tol',
  'Lasso around line art (e.g. hair strands) to fill all closed areas inside without affecting the background. Press Esc to cancel.':
    'Rodea un lineart (por ejemplo, mechones de pelo) para rellenar solo las zonas cerradas de dentro sin afectar al fondo. Pulsa Esc para cancelar.',
  'Brush over outlines and tight corners to fill only tiny enclosed unfilled pixels. Press [ / ] to resize, Esc to cancel.':
    'Pasa el pincel por los bordes de las líneas y las esquinas cerradas para rellenar solo los píxeles pequeños sin rellenar. Pulsa [ / ] para cambiar el tamaño y Esc para cancelar.',

  // Easy Fill Brush
  'Easy Fill Brush': 'Pincel de relleno fácil',
  Hatching: 'Tramado',
  'Ignore Hatching': 'Ignorar el tramado',
  'Brush over lineart to fill every area the stroke crosses':
    'Pasa el pincel sobre el lineart para rellenar todas las zonas que cruce el trazo',
  'Hatching and texture lines up to this wide do not stop the fill. 0 turns it off':
    'El tramado y las líneas de textura de hasta este ancho no detienen el relleno. 0 lo desactiva',
  'Brush across the areas you want to fill. Each one is filled up to its outline when you release. Press [ / ] to resize, Esc to cancel.':
    'Pasa el pincel por las zonas que quieras rellenar. Al soltar, cada una se rellena hasta su contorno. Pulsa [ / ] para cambiar el tamaño y Esc para cancelar.',

  // Selection Tools
  Rect: 'Rectángulo',
  Lasso: 'Lazo',
  Wand: 'Varita',
  Erase: 'Borrar',
  'Selection Mode': 'Modo de selección',
  'New selection': 'Nueva selección',
  'Add to selection': 'Añadir a la selección',
  'Subtract from selection': 'Restar de la selección',
  'Intersect with selection': 'Intersecar con la selección',
  Contiguous: 'Contiguo',
  'Wand Refer Mode': 'Modo de referencia de la varita',
  Ref: 'Ref',
  'Cut Selection (Ctrl+X)': 'Cortar la selección (Ctrl+X)',
  'Copy Selection (Ctrl+C)': 'Copiar la selección (Ctrl+C)',
  'Paste to New Layer (Ctrl+V)': 'Pegar en una capa nueva (Ctrl+V)',
  'Move Selected Section to New Layer (Ctrl+Shift+J)':
    'Mover la selección a una capa nueva (Ctrl+Shift+J)',
  'Move to New Layer': 'Mover a una capa nueva',
  'Delete Selected Section (Del)': 'Borrar el contenido de la selección (Supr)',
  'Delete Outside Selected Section': 'Borrar fuera de la selección',
  'Delete Outside': 'Eliminar lo de fuera',
  'Invert Selection': 'Invertir la selección',
  'Transform Selection (Ctrl+T)': 'Transformar la selección (Ctrl+T)',
  'Deselect (Ctrl+D)': 'Deseleccionar (Ctrl+D)',

  // Gradient Tool
  'Gradient Type': 'Tipo de degradado',
  Mesh: 'Malla',
  'Use FG / BG': 'Usar color frontal y fondo',
  'Stops ({count})': 'Paradas ({count})',
  '+ Add': '+ Añadir',
  'Stop {n} Position': 'Posición de la parada {n}',
  'Position: {pct}%': 'Posición: {pct}%',
  'Stop {n} Opacity': 'Opacidad de la parada {n}',
  'Stop Opacity %': 'Opacidad de la parada (%)',
  'Remove Stop': 'Eliminar la parada',
  Repeat: 'Repetir',
  'Gradient Repeat': 'Repetición del degradado',
  Clamp: 'Sin repetición',
  Reflect: 'Reflejar',
  Mirror: 'Espejo',
  Reverse: 'Invertir',
  'Gradient Blend Mode': 'Modo de fusión del degradado',
  Dither: 'Tramado',
  Columns: 'Columnas',
  Rows: 'Filas',
  'Rotate Mesh': 'Girar la malla',
  'Vertices ({selected}/{total})': 'Vértices ({selected}/{total})',
  'Shift+Click or drag box to multi-select vertices':
    'Usa Shift+clic o arrastra un rectángulo para seleccionar varios vértices',
  'Node #{n}': 'Nodo n.º {n}',
  '{count} Nodes': '{count} nodos',
  '{count} Nodes (Mixed)': '{count} nodos (mixto)',
  'Use FG': 'Usar color frontal',
  'Apply current foreground color to selected vertices':
    'Aplica el color frontal actual a los vértices seleccionados',
  'Node Opacity': 'Opacidad del nodo',
  'Nodes Opacity': 'Opacidad de los nodos',
  'Create Mesh': 'Crear malla',
  'Reset Mesh': 'Restablecer la malla',
  'Apply (Enter)': 'Aplicar (Intro)',
  'Cancel (Esc)': 'Cancelar (Esc)',

  // Retouch Tool
  'Retouch Mode': 'Modo de retoque',
  Smudge: 'Difuminar',
  Blur: 'Desenfocar',
  Dodge: 'Sobreexponer',
  Burn: 'Subexponer',
  'Clone Stamp': 'Tampón de clonar',
  Exposure: 'Exposición',
  'Finger Painting': 'Dedo',
  Range: 'Rango',
  'Tonal Range': 'Rango tonal',
  Shadows: 'Sombras',
  Mid: 'Medios tonos',
  'Protect Tones': 'Proteger tonos',
  'Click Canvas to Set Origin...': 'Haz clic en el lienzo para fijar el origen...',
  'Pick Source (Alt+Click)': 'Elegir el origen (Alt+clic)',
  'Origin: {x}, {y}': 'Origen: {x}, {y}',
  'No source set': 'Origen sin definir',
  Aligned: 'Alineado',
  Sample: 'Muestra',

  // Pen Tool (Vector / Bézier)
  'Bézier Pen': 'Pluma Bézier',
  'Pen Mode': 'Modo de pluma',
  Draw: 'Dibujar',
  'Edit Nodes': 'Editar nodos',
  'Stroke Width': 'Ancho del trazo',
  'Stroke Path': 'Trazar el trazado',
  'Fill Closed Path': 'Rellenar el trazado cerrado',
  'Fill Color Source': 'Origen del color de relleno',
  Primary: 'Primario',
  Sub: 'Secundario',
  'Rubber Band': 'Banda elástica',
  'Path: {count} anchor': 'Trazado: {count} punto de anclaje',
  'Path: {count} anchors': 'Trazado: {count} puntos de anclaje',
  'Path: {count} anchor (Closed)': 'Trazado: {count} punto de anclaje (cerrado)',
  'Path: {count} anchors (Closed)': 'Trazado: {count} puntos de anclaje (cerrado)',
  'Open Path': 'Abrir el trazado',
  'Close Path': 'Cerrar el trazado',
  'Smooth / Corner': 'Suave / esquina',
  'Delete Node': 'Eliminar el nodo',
  'Commit (Enter)': 'Confirmar (Intro)',
  'Click: corner · Drag: handles · Alt+Drag: break · Ctrl: edit nodes · Click curve in Edit: split':
    'Clic: esquina · Arrastrar: manejadores · Alt+arrastrar: romper · Ctrl: editar nodos · Clic en la curva en edición: dividir',

  // Shape Tool
  'Geometric Shape': 'Figura geométrica',
  'Shape Type': 'Tipo de figura',
  Rectangle: 'Rectángulo',
  'Rounded Rect': 'Rectángulo redondeado',
  Rounded: 'Redondeado',
  Ellipse: 'Elipse',
  Triangle: 'Triángulo',
  Polygon: 'Polígono',
  Star: 'Estrella',
  Line: 'Línea',
  Arrow: 'Flecha',
  'Shape Style': 'Estilo de la figura',
  Both: 'Trazo y relleno',
  'Fill Color': 'Color de relleno',
  'Shape Fill Color': 'Color de relleno de la figura',
  'Corner Radius': 'Radio de las esquinas',
  Points: 'Puntas',
  Sides: 'Lados',
  'Inner Ratio': 'Proporción interior',
  'Dashed Line': 'Línea discontinua',
  'Dash Length': 'Longitud de los guiones',
  'Dash Gap': 'Separación de los guiones',
  Cap: 'Extremo',
  Corner: 'Unión',
  'Constrain (Shift)': 'Restringir (Shift)',
  'Lock 1:1 aspect ratio or 15° angle increments (or hold Shift while dragging)':
    'Fija la proporción 1:1 o los saltos de 15° (o mantén Shift mientras arrastras)',
  'From Center (Alt)': 'Desde el centro (Alt)',
  'Draw symmetrically from center (or hold Alt while dragging)':
    'Dibuja de forma simétrica desde el centro (o mantén Alt mientras arrastras)',

  // Liquify Tool
  'Liquify Mode': 'Modo de licuado',
  Push: 'Empujar',
  Expand: 'Expandir',
  Pinch: 'Contraer',
  'Push Left': 'Empujar a la izquierda',
  'Push Right': 'Empujar a la derecha',
  'Twirl CW': 'Girar a la derecha',
  'Twirl CCW': 'Girar a la izquierda',
  Reconstruct: 'Reconstruir',
  'Multi-layer': 'Varias capas',
  'Multi-Layer': 'Varias capas',
  'Apply Liquify simultaneously to all visible unlocked layers (or multi-selected layers / active folder)':
    'Aplica el licuado a la vez a todas las capas visibles y desbloqueadas (o a las capas seleccionadas y a la carpeta activa)',

  // Text Tool
  'Plain White': 'Blanco liso',
  'Reset to plain white text without outline':
    'Restablecer a texto blanco liso sin contorno',
  Font: 'Fuente',
  'Font Family': 'Familia tipográfica',
  'Text Orientation': 'Orientación del texto',
  'Toggle Horizontal / Vertical Writing Mode': 'Alternar la escritura horizontal y la vertical',
  Horiz: 'Horiz',
  Vert: 'Vert',
  'Bold (Ctrl+B)': 'Negrita (Ctrl+B)',
  'Italic (Ctrl+I)': 'Cursiva (Ctrl+I)',
  'Underline (Ctrl+U)': 'Subrayado (Ctrl+U)',
  'Align left': 'Alinear a la izquierda',
  'Align center': 'Centrar',
  'Align right': 'Alinear a la derecha',
  'Font Size': 'Tamaño de la fuente',
  'Line Height': 'Interlineado',
  'Letter Spacing': 'Espaciado entre letras',
  'Text Color': 'Color del texto',
  'Text Color ({color})': 'Color del texto ({color})',
  'Custom Text Color': 'Color de texto personalizado',
  'Copy current brush color': 'Copiar el color actual del pincel',
  Outline: 'Contorno',
  'Outline Width': 'Ancho del contorno',
  'Outline Color': 'Color del contorno',
  'Outline Color ({color})': 'Color del contorno ({color})',
  '• Click canvas to type, or drag to create a wrapped text box':
    '• Haz clic en el lienzo para escribir o arrastra para crear un cuadro de texto con ajuste',
  '• Click existing text to re-edit non-destructively':
    '• Haz clic en un texto existente para volver a editarlo sin destruirlo',
  '• Latest typography settings save automatically':
    '• Los últimos ajustes tipográficos se guardan automáticamente',

  // Transform, Object, Frame, Balloon, Vector Edit, 3D & Misc Tools
  'Transform & Warp': 'Transformar y deformar',
  'Free Transform': 'Transformación libre',
  Free: 'Libre',
  Perspective: 'Perspectiva',
  'Puppet Warp': 'Deformación de marioneta',
  'Cage Transform': 'Transformación de jaula',
  'Start Free Transform (Ctrl+T)': 'Iniciar la transformación libre (Ctrl+T)',
  'Shift: keep aspect · Enter: apply · Esc: cancel':
    'Shift: mantener la proporción · Intro: aplicar · Esc: cancelar',
  'Use the floating transform bar on the canvas to switch between {free}, {perspective}, {mesh}, {puppet}, and {cage}.':
    'Usa la barra flotante de transformación del lienzo para cambiar entre {free}, {perspective}, {mesh}, {puppet} y {cage}.',
  'Puppet Warp Tips': 'Consejos para la deformación de marioneta',
  '• Click artwork to place 5–6 joint pins':
    '• Haz clic en la ilustración para colocar de 5 a 6 clavijas de articulación',
  '• Drag pins to bend arms, head, or folds':
    '• Arrastra las clavijas para doblar brazos, cabeza o pliegues',
  '• Drag ring handle or Alt+Drag to tilt/rotate':
    '• Arrastra el tirador en anillo o usa Alt+arrastrar para inclinar y rotar',
  '• Right-click or Delete removes a pin':
    '• El clic derecho o la tecla Supr quitan una clavija',
  'Cage Transform Tips': 'Consejos para la transformación con jaula',
  '• Drag vertices or edges to warp smoothly':
    '• Arrastra vértices o bordes para deformar con suavidad',
  '• Switch to Edit Cage to add/shape points':
    '• Cambia a Editar jaula para añadir y dar forma a los puntos',
  '• Click Redraw to outline a specific region':
    '• Haz clic en Redibujar para delimitar una zona concreta',
  'Apply: Enter': 'Aplicar: Intro',
  'Cancel: Esc': 'Cancelar: Esc',

  'Object Tool': 'Herramienta Objeto',
  Object: 'Objeto',
  'Click any non-destructive Text layer on the canvas to reopen its editor without quality loss.':
    'Haz clic en cualquier capa de texto no destructiva del lienzo para volver a abrir su editor sin perder calidad.',

  'Frame Border Folder': 'Carpeta de marco de viñeta',
  'Frame Mode': 'Modo de marco',
  Divide: 'Dividir',
  'Divide Method': 'Método de división',
  'Divide Frame Border (Same Folder)': 'Dividir el marco de viñeta (misma carpeta)',
  'Divide Frame Folder (2 Folders)': 'Dividir la carpeta de marcos (2 carpetas)',
  'Hold Shift to keep the dividing line straight (15° steps).':
    'Mantén Mayús para mantener recta la línea de división (pasos de 15°).',
  'Border Width': 'Ancho del borde',
  'Vert Gutter': 'Margen vertical',
  'Horiz Gutter': 'Margen horizontal',
  'Frame Background': 'Fondo de la viñeta',
  'Move Panel Corner': 'Mover esquina de la viñeta',
  'Move Panel Edge': 'Mover borde de la viñeta',
  'Move Panel': 'Mover viñeta',
  'Extend Panel': 'Ampliar viñeta',
  'Change Panel Style': 'Cambiar estilo de la viñeta',
  'Delete Panel': 'Eliminar viñeta',
  'A frame folder needs at least one panel. Delete the folder instead.':
    'Una carpeta de marco necesita al menos una viñeta. Elimina la carpeta en su lugar.',
  'Border Color': 'Color del borde',
  'Panel Fill': 'Relleno de la viñeta',
  'Click a panel to select it. Drag its edges, corners or inside; click a yellow triangle to extend it to the next panel or the page edge.':
    'Haz clic en una viñeta para seleccionarla. Arrastra sus bordes, esquinas o interior; haz clic en un triángulo amarillo para ampliarla hasta la siguiente viñeta o el borde de la página.',
  Empty: 'Sin elementos',

  Border: 'Borde',

  '3D Tool Mode': 'Modo de la herramienta 3D',
  '3D Stage': 'Escenario 3D',
  'Camera Orbit': 'Órbita de la cámara',
  'Camera Pan': 'Desplazar la cámara',
  'Model Move': 'Mover el modelo',
  'Model Rotate': 'Rotar el modelo',
  'Model Scale': 'Escalar el modelo',
  'Toggle Gizmo Coordinate Space': 'Cambiar el espacio de coordenadas del gizmo',
  World: 'Mundo',
  Local: 'Local',
  '3D Shading': 'Sombreado 3D',
  Shaded: 'Sombreado',
  Toon: 'Toon',
  Wireframe: 'Alambre',
  Silhouette: 'Silueta',
  'Directional Light': 'Luz direccional',
  FOV: 'Ángulo de visión (FOV)',
  Snap: 'Ajuste',
  Grid: 'Cuadrícula',

  'Click or drag on canvas to sample color · Hold Alt with any brush for temporary eyedropper':
    'Haz clic o arrastra en el lienzo para tomar un color · Mantén Alt con cualquier pincel para usar el cuentagotas temporal',
  'Click or drag directly on the canvas.':
    'Haz clic o arrastra directamente sobre el lienzo.',
  'Flip View H': 'Voltear la vista horizontalmente',
  'Flip View V': 'Voltear la vista verticalmente',
  'Reset Angle': 'Restablecer el ángulo',
  Rotate: 'Rotar',
  'Fill Paper': 'Rellenar con papel',
  Single: 'Único',
  Visible: 'Visible',
  Smart: 'Inteligente',
  In: 'Entrada',
  Out: 'Salida',
  'In & Out': 'Entrada y salida',
  Lead: 'Inicial',
  Track: 'Seguimiento',

  // Per-pen pressure sensitivity customization
  'Reset Curve': 'Restablecer la curva',
  'Copied pressure settings': 'Ajustes de presión copiados',
  'Pasted pressure settings': 'Ajustes de presión pegados',
  'Pressure settings reset to pen default': 'Ajustes de presión restablecidos a los valores del lápiz',
  'Copy pressure settings from this pen': 'Copiar los ajustes de presión de este lápiz',
  'Paste pressure settings onto this pen': 'Pegar los ajustes de presión en este lápiz',
  'Reset pressure settings to this pen default': 'Restablecer los ajustes de presión de este lápiz',
  Sensitivity: 'Sensibilidad',
  'Adjust how lightly or firmly you need to press with this pen':
    'Ajusta la fuerza con la que necesitas presionar con este lápiz (más suave o más firme)',
  Firmer: 'Más firme',
  Lighter: 'Más suave',
  'Min Size': 'Tamaño mínimo',
  'Opacity by Pressure': 'Opacidad según la presión',
  'Min Opacity': 'Opacidad mínima',
  'Flow by Pressure': 'Flujo según la presión',
  'Min Flow': 'Flujo mínimo',
  'Start Threshold': 'Umbral de inicio',
  'Ignore ultra-light stylus touches below this pressure threshold':
    'Ignora los toques muy ligeros por debajo de este umbral de presión',
  'Max Pressure': 'Presión máxima',
  'Reach full 100% output at this input pressure (lower = easier to reach max size)':
    'Alcanza el 100 % de salida con esta presión de entrada (cuanto más bajo, menos fuerza hace falta para el tamaño máximo)',
  'Pressure Smoothing': 'Suavizado de la presión',
  'Smooth out pen pressure jitter (0% = raw instantaneous response)':
    'Suaviza las pequeñas variaciones de la presión (0 % = respuesta inmediata sin filtrar)',
  'Bypass Global Curve': 'Omitir la curva global',
  'Use only this pen pressure curve and ignore the global tablet curve in Settings':
    'Usa solo la curva de presión de este lápiz e ignora la curva global de la tableta de Ajustes',
  'Pen Pressure Curve': 'Curva de presión del lápiz',
  'Enable Pen Pressure': 'Activar la presión del lápiz',
  'Draw on the scratchpad to monitor live input':
    'Dibuja en la superficie de pruebas para ver la entrada de presión en tiempo real',
  'Pressure Targets': 'Destinos de la presión',
  'Input Range & Smoothing': 'Rango de entrada y suavizado',
  'Open Pressure tab in Brush Studio': 'Abrir la pestaña Presión del Estudio de pinceles',
  'Pen Pressure Sensitivity Settings': 'Ajustes de sensibilidad a la presión del lápiz',
  'Customize Pressure Sensitivity for {name}': 'Personalizar la sensibilidad a la presión de {name}',
  '{name} — Pressure': '{name} — Presión',
  'Pressure Sensitivity...': 'Sensibilidad a la presión...',
  'Applies globally to all pens. Each pen can also customize its own pressure curve, sensitivity, input range, smoothing, or bypass this global curve in Tool Properties or Brush Studio.':
    'Se aplica a todos los lápices de forma global. Cada lápiz también puede ajustar su propia curva de presión, sensibilidad, rango de entrada y suavizado, o ignorar esta curva global en las propiedades de la herramienta o en el Estudio de pinceles.',

  // Contextual homonym disambiguations
  'brushName::Feather': 'Plumas',
  'bristleTip::Flat': 'Plano',
  'gradientPreset::Chrome': 'Cromo',
  'gradientPreset::Sky': 'Cielo',
  'gradientPreset::Sunset': 'Atardecer',
  'fillOption::Empty': 'Sin relleno',

  // Default brush deletion & restoration
  'Default brush': 'Pincel predeterminado',
  'Delete {name}': 'Eliminar {name}',
  'Are you sure you want to delete default brush "{name}"?':
    '¿Seguro que quieres eliminar el pincel predeterminado “{name}”?',
  'You can restore deleted default brushes anytime from the Sub Tool panel.':
    'Puedes restaurar los pinceles predeterminados eliminados en cualquier momento desde el panel Subherramienta.',
  'Deleted brush "{name}"': 'Pincel “{name}” eliminado',
  'Restore Default Brushes': 'Restaurar los pinceles predeterminados',
  'Restore Default Brushes ({count} deleted)': 'Restaurar los pinceles predeterminados ({count} eliminados)',
  'Restore all {count} deleted default brushes?':
    '¿Restaurar los {count} pinceles predeterminados eliminados?',
  'Your custom brushes and groups will not be affected.':
    'Tus pinceles y grupos personalizados no se verán afectados.',
  'Restored default brushes': 'Pinceles predeterminados restaurados',
  'No brushes available. Import (.inkb / .sut / .sutg), click New, or restore default brushes.':
    'No hay pinceles disponibles. Importa uno (.inkb / .sut / .sutg), pulsa Nuevo o restaura los pinceles predeterminados.',
  // Liquify targets & Brush Studio tip library
  'Liquify Target Layers': 'Capas afectadas por Licuar',
  'Which layers Liquify warps': 'Qué capas deforma Licuar',
  'Current Layer': 'Capa actual',
  'Selected Layers': 'Capas seleccionadas',
  'All Visible Layers': 'Todas las capas visibles',
  'Target Layers': 'Capas objetivo',
  'Select an unlocked, visible raster layer to use Liquify': 'Selecciona una capa ráster visible y desbloqueada para usar Licuar',
  'Select one or more unlocked, visible raster layers to use Liquify': 'Selecciona una o más capas ráster visibles y desbloqueadas para usar Licuar',
  'Liquify needs the graphics card (Metal).': 'Licuar necesita la tarjeta gráfica (Metal).',
  'Liquify needs the graphics card (DirectX 12). It is not available in CPU Compatibility Mode.': 'Licuar necesita la tarjeta gráfica (DirectX 12). No está disponible en el Modo de compatibilidad CPU.',
  'Liquify needs the graphics card (Vulkan). It is not available in CPU Compatibility Mode.': 'Licuar necesita la tarjeta gráfica (Vulkan). No está disponible en el Modo de compatibilidad CPU.',
  'Splatter': 'Salpicadura',
  'Bristle': 'Cerdas',
  'Dots': 'Puntos',
  'Sampled': 'Muestreada',
  'Delete tip {name}': 'Eliminar la punta {name}',
  'Rename tip {name}': 'Cambiar el nombre de la punta {name}',
  'selection::Expand': 'Expandir',
  'selection::Contract': 'Contraer',
  'Import an image as a tip': 'Importar una imagen como punta',
  'Capture from Canvas': 'Capturar del lienzo',
  'Drag a box over your canvas and use it as the tip': 'Arrastra un recuadro sobre el lienzo y úsalo como punta',
  'Open a canvas to capture a tip from it': 'Abre un lienzo para capturar una punta',
  'Swap ink and empty areas of the current tip': 'Intercambia las zonas con tinta y vacías de la punta actual',
  'Import an image to create a sampled tip.': 'Importa una imagen para crear una punta muestreada.',
  'Dark ink becomes the tip, paper becomes empty. Saved tips: {count}/{max}': 'La tinta oscura se convierte en la punta y el papel queda vacío. Puntas guardadas: {count}/{max}',
  'Tip applied, but the tip library is full — delete a few tips to keep new ones': 'Punta aplicada, pero la biblioteca está llena: elimina algunas puntas para guardar nuevas',
  'That picture has no ink to turn into a tip': 'Esa imagen no tiene tinta para convertirla en punta',
  'Nothing left after inverting this tip': 'Al invertir esta punta no queda nada',
  'Drag a box over the artwork to capture a tip': 'Arrastra un recuadro sobre el dibujo para capturar una punta',
  'Canvas capture needs the desktop canvas engine': 'La captura del lienzo necesita el motor de lienzo de escritorio',
  'No ink found in that area — try a darker mark': 'No hay tinta en esa zona; prueba con un trazo más oscuro',
  'Could not capture the canvas': 'No se pudo capturar el lienzo',
  'Capturing tip...': 'Capturando punta...',
  'Drag over the canvas to capture a brush tip · Esc to cancel': 'Arrastra sobre el lienzo para capturar una punta de pincel · Esc para cancelar',
  'Cancel capture': 'Cancelar captura',
  'Live Preview ON — edits update drawn strokes in real time': 'Vista previa en vivo ACTIVADA: los cambios actualizan los trazos dibujados en tiempo real',
  'Live Preview OFF — strokes stay frozen for comparison': 'Vista previa en vivo DESACTIVADA: los trazos quedan fijos para comparar',
  'Live': 'En vivo',
  'Show Sample S-Curve Stroke': 'Mostrar trazo de muestra en S',
  'New Brush': 'Pincel nuevo',
  'No decoration brushes. Import (.inkb / .sut / .sutg) or click New to add one.': 'No hay pinceles de decoración. Importa uno (.inkb / .sut / .sutg) o haz clic en Nuevo para añadirlo.',
  'Stabilizer Presets & Pull-String Mode': 'Preajustes del estabilizador y modo de cuerda',
  'Pull': 'Cuerda',
  'Stabilizer Presets & Mode': 'Preajustes y modo del estabilizador',
  'Stabilizer Mode': 'Modo del estabilizador',
  'CSP Smooth': 'Suavizado CSP',
  'Pull-String': 'Cuerda tensa',
  'String Radius': 'Radio de la cuerda',
  'Stabilizer Presets': 'Preajustes del estabilizador',
  'Precision': 'Precisión',
  'GPU Cursor Options': 'Opciones del cursor GPU',
  'GPU Brush Cursor Options (Center Dot, Crosshair, Direction Tick)': 'Opciones del cursor de pincel GPU (punto central, cruz, marca de dirección)',
  'Center Dot': 'Punto central',
  'Crosshair': 'Cruz',
  'Dot Min Radius': 'Radio mínimo del punto',
  'Direction Tick': 'Marca de dirección',
};
