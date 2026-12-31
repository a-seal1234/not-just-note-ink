import { TranslationDictionary } from '../types';

export const ES_WORKSPACE: TranslationDictionary = {
  // =========================================================================
  // Workspace Panel Titles & Short Titles (src/types/workspace.ts)
  // =========================================================================
  'Tool': 'Herramienta',
  'Sub Tool': 'Subherramienta',
  'Tool Property': 'Propiedades de la herramienta',
  'Brush Size': 'Tamaño del pincel',
  'Navigator': 'Navegador',
  'References': 'Referencias',
  '3D Studio': 'Estudio 3D',
  'Info': 'Información',
  'Color Wheel': 'Círculo cromático',
  'Color Sliders': 'Deslizadores de color',
  'Color Sets': 'Conjuntos de colores',
  'Color History': 'Historial de colores',
  'History': 'Historial',
  'Quick Access': 'Acceso rápido',
  'Auto Action': 'Acción automática',

  // Narrow icon-strip / tab short labels
  'panelShort::Tool': 'Herram.',
  'panelShort::Sub': 'Sub',
  'panelShort::Prop': 'Prop.',
  'panelShort::Size': 'Tamaño',
  'panelShort::Nav': 'Nav.',
  'panelShort::Refs': 'Refs.',
  'panelShort::3D': '3D',
  'panelShort::Info': 'Info',
  'panelShort::Color': 'Color',
  'panelShort::Sliders': 'Desliz.',
  'panelShort::Sets': 'Conj.',
  'panelShort::Recent': 'Reciente',
  'panelShort::Layer': 'Capa',
  'panelShort::Hist': 'Hist.',
  'panelShort::Quick': 'Rápido',
  'panelShort::Actions': 'Acciones',

  // =========================================================================
  // Workspace Presets & Command Catalog (src/types/workspace.ts, workspacePresets.ts)
  // =========================================================================
  'Default Illustration': 'Ilustración predeterminada',
  'Photoshop Studio': 'Estudio Photoshop',
  'Clip Studio': 'Clip Studio',
  'Animate Studio': 'Estudio Animate',
  'Toonz Studio': 'Estudio Toonz',
  'Everything on the right like in Adobe Animate: tools at the edge, properties next to them':
    'Todo a la derecha como en Adobe Animate: herramientas en el borde y propiedades al lado',
  'Like OpenToonz: tools left, options on top, color and palette right':
    'Como OpenToonz: herramientas a la izquierda, opciones arriba, color y paleta a la derecha',
  'Manga Studio': 'Estudio de manga',
  'Minimalist Tablet': 'Tableta minimalista',
  'Balanced Atelier layout with brushes left & color/layers right':
    'Diseño de atelier equilibrado: pinceles a la izquierda y color/capas a la derecha',
  'Slim left tool rail, right Color/Brushes/Layers stack & top Options Bar':
    'Barra de herramientas estrecha a la izquierda, pila de Color/Pinceles/Capas a la derecha y barra de opciones arriba',
  'Classic CSP SubTool / Property / Color left + Navigator / Layers right':
    'Configuración clásica de CSP: Subherramienta / Propiedades / Color a la izquierda y Navegador / Capas a la derecha',
  'Inking-first panels with dedicated Quick Access & Brush Size stack':
    'Paneles centrados en el entintado, con Acceso rápido y Tamaño del pincel siempre visibles',
  'Collapsed icon rails for maximum pen-display canvas space':
    'Barras de iconos plegadas para maximizar el espacio de lienzo en tableta con pantalla',

  // Command catalog labels & shortLabels
  'Flip Horizontal': 'Voltear horizontalmente',
  'Flip H': 'Voltear H',
  'Flip Vertical': 'Voltear verticalmente',
  'Flip V': 'Voltear V',
  'Value Check (Live B/W)': 'Comprobación de valores (B/N en vivo)',
  'Value': 'Valor',
  'Clear Layer': 'Borrar la capa',
  'Merge Down': 'Combinar hacia abajo',
  'Merge': 'Combinar',
  'New Layer': 'Nueva capa',
  'New Lyr': 'Nueva',
  'Duplicate Layer': 'Duplicar la capa',
  'Dup Lyr': 'Duplicar',
  'Free Transform': 'Transformación libre',
  'Transf': 'Transf.',
  'Desel': 'Deselec.',
  'Reset Zoom': 'Restablecer el zoom',
  'Fit': 'Ajustar',
  'Reset Zoom to 100%': 'Restablecer el zoom al 100%',
  '100%': '100%',
  'Reset Rotation': 'Restablecer la rotación',
  '0°': '0°',
  'Swap Colors': 'Intercambiar colores',
  'Swap': 'Intercambiar',
  'Transparent Ink': 'Tinta transparente',
  'Transp': 'Transp.',
  'Pick': 'Cuentagotas',
  'Lasso Selection': 'Selección con lazo',
  'Toggle Fullscreen': 'Alternar pantalla completa',
  'Full': 'Pantalla',
  'Focus Mode (Hide Palettes)': 'Modo de concentración (ocultar paletas)',
  'Focus': 'Enfoque',
  'Quick Brush Panel': 'Panel de pinceles rápidos',
  'Ink Black': 'Negro tinta',
  'Paper White': 'Blanco papel',
  'Favorites': 'Favoritos',

  // Workspace bundle validation (src/utils/workspacePresets.ts)
  'Workspace file is empty.': 'El archivo del espacio de trabajo está vacío.',
  'Workspace file exceeds maximum allowed size (256 KB).':
    'El archivo del espacio de trabajo supera el tamaño máximo permitido (256 KB).',
  'Workspace file is not valid JSON.': 'El archivo del espacio de trabajo no es un JSON válido.',
  'Workspace file root must be a JSON object.':
    'La raíz del archivo del espacio de trabajo debe ser un objeto JSON.',
  'Invalid workspace format identifier. Expected "{expected}".':
    'Identificador de formato del espacio de trabajo no válido. Se esperaba «{expected}».',
  'Unsupported workspace schema version: {version}. Expected version {expected}.':
    'Versión de esquema del espacio de trabajo no compatible: {version}. Se esperaba la versión {expected}.',
  'Workspace file must include a non-empty "name" string.':
    'El archivo del espacio de trabajo debe incluir una cadena «name» no vacía.',
  'Workspace file contains no valid dock or floating panels.':
    'El archivo del espacio de trabajo no contiene paneles acoplados ni flotantes válidos.',
  'Bundled "appearance" field must be an object.':
    'El campo «appearance» incluido debe ser un objeto.',
  'Invalid bundled appearance: {error}': 'Apariencia incluida no válida: {error}',

  // =========================================================================
  // Dock Workspace & Floating Panel Window (DockWorkspace.tsx, FloatingPanelWindow.tsx)
  // =========================================================================
  'Panel': 'Panel',
  'Palette Dock Options': 'Opciones de acople de la paleta',
  'Panel Options': 'Opciones del panel',
  '{title} — Drag tab to move, split side-by-side, or detach':
    '{title} — Arrastra la pestaña para moverla, dividirla en paralelo o separarla',
  '{title} — Drag tab to split or dock': '{title} — Arrastra la pestaña para dividir o acoplar',
  '{title} (Click to pop out — position locked)': '{title} (Haz clic para separar — posición bloqueada)',
  '{title} (Click to pop out, drag to move or detach)':
    '{title} (Haz clic para separar; arrastra para mover o desacoplar)',
  '{title} (Position locked)': '{title} (Posición bloqueada)',
  '{title} Floating Panel': 'Panel flotante {title}',
  'Expand {title}': 'Expandir {title}',
  'Hide {title}': 'Ocultar {title}',
  'Close {title}': 'Cerrar {title}',
  'Detach {title}': 'Separar {title}',
  'Detach Tool panel': 'Separar el panel de herramientas',
  'Detach & Float Palette': 'Separar y flotar la paleta',
  'Detach & Float Tool Panel': 'Separar y flotar el panel de herramientas',
  'Reattach {title} to dock': 'Volver a acoplar {title}',
  'Reattach to Dock': 'Volver a acoplar',
  'Expand Panel': 'Expandir panel',
  'Collapse Panel': 'Contraer panel',
  'Hide / Collapse Panel': 'Ocultar / contraer panel',
  'Close Palette': 'Cerrar paleta',
  'Close Panel': 'Cerrar panel',
  'Dismiss Popover (Esc)': 'Cerrar la ventana emergente (Esc)',
  'Collapse Dock Strip': 'Contraer la tira de acople',
  'Collapse Dock Column to Icon Strip': 'Contraer la columna de acople a tira de iconos',
  'Expand Dock Column': 'Expandir la columna de acople',
  'Expand & Pin Column': 'Expandir y fijar la columna',
  'Collapse Bottom Dock': 'Contraer el acople inferior',
  'Expand Bottom Dock': 'Expandir el acople inferior',
  'Move to Left Dock': 'Mover al acople izquierdo',
  'Move to Right Dock': 'Mover al acople derecho',
  'Move to Bottom Dock': 'Mover al acople inferior',
  'Move to New Column': 'Mover a una columna nueva',
  'Dock to Left': 'Acoplar a la izquierda',
  'Dock to Right': 'Acoplar a la derecha',
  'Dock to Bottom': 'Acoplar abajo',
  'Dock to Strip': 'Acoplar a la barra de iconos',
  'Dock Left Edge': 'Acoplar al borde izquierdo',
  'Dock Right Edge': 'Acoplar al borde derecho',
  'New Left Column': 'Nueva columna izquierda',
  'New Right Column': 'Nueva columna derecha',
  'Add as Tab': 'Añadir como pestaña',
  'Group with {title}': 'Agrupar con {title}',
  'Split Left': 'Dividir a la izquierda',
  'Split Right': 'Dividir a la derecha',
  'Split Side-by-Side Left': 'Dividir en paralelo a la izquierda',
  'Split Side-by-Side Right': 'Dividir en paralelo a la derecha',
  'Side-by-Side with Above': 'En paralelo con el de arriba',
  'Side-by-Side with Below': 'En paralelo con el de abajo',
  'Stack Above': 'Apilar encima',
  'Stack Below': 'Apilar debajo',
  'Drop to create new Left Dock column': 'Suelta para crear una columna nueva en el acople izquierdo',
  'Drop to create new Right Dock column': 'Suelta para crear una columna nueva en el acople derecho',
  'Drop to dock beneath the canvas': 'Suelta para acoplar debajo del lienzo',
  'Drag outside to float': 'Arrastra fuera para que flote',
  'Release to float': 'Suelta para que flote',
  'Drag to move or dock — Double-click to collapse/expand':
    'Arrastra para mover o acoplar — doble clic para contraer o expandir',
  'Position locked': 'Posición bloqueada',
  'Position locked — Double-click to collapse/expand':
    'Posición bloqueada — doble clic para contraer o expandir',
  'Width locked': 'Ancho bloqueado',
  'Height locked': 'Alto bloqueado',
  'Size locked': 'Tamaño bloqueado',
  'Drag to resize': 'Arrastra para cambiar el tamaño',
  'Drag to resize width': 'Arrastra para cambiar el ancho',
  'Drag to resize height': 'Arrastra para cambiar el alto',
  'Drag to resize dock column': 'Arrastra para cambiar el ancho de la columna de acople',
  'Drag to resize Bottom Dock height': 'Arrastra para cambiar el alto del acople inferior',
  'Drag to resize side-by-side palettes': 'Arrastra para cambiar el ancho de las paletas en paralelo',
  'Drag to resize stacked palettes': 'Arrastra para cambiar el alto de las paletas apiladas',

  // =========================================================================
  // Welcome Screen & Community Links (WelcomeScreen.tsx, SocialIcons.tsx)
  // =========================================================================
  'Ink Studio · Free & Open Source': 'Ink Studio · Gratis y de código abierto',
  'Studio Workspace': 'Espacio de trabajo del estudio',
  'Welcome back, {name}': 'Hola de nuevo, {name}',
  'Good to see you, {name}': 'Qué bueno verte, {name}',
  'Hello again, {name}': 'Hola otra vez, {name}',
  'Ready to draw, {name}?': '¿A dibujar, {name}?',
  "Let's make something, {name}": 'Creemos algo, {name}',
  'The canvas missed you, {name}': 'El lienzo te extrañaba, {name}',
  'Welcome back': 'Hola de nuevo',
  'Good to see you': 'Qué bueno verte',
  'Hello again': 'Hola otra vez',
  'Ready to draw?': '¿A dibujar?',
  "Let's make something": 'Creemos algo',
  'The canvas missed you': 'El lienzo te extrañaba',
  'Start a new canvas or open a file to begin drawing.': 'Crea un lienzo nuevo o abre un archivo para empezar a dibujar.',
  'New Canvas': 'Nuevo lienzo',
  'Open File': 'Abrir archivo',
  'Quick-Start Canvases': 'Lienzos de inicio rápido',
  'Quick-Start Sheets': 'Plantillas de inicio rápido',
  '1-click canvas': 'Lienzo en un clic',
  'Custom...': 'Personalizado...',
  'Size, DPI & mode': 'Tamaño, PPP y modo',
  'Illustration 4K': 'Ilustración 4K',
  'Manga B4': 'Manga B4',
  'Webtoon': 'Webtoon',
  'Square Study': 'Estudio cuadrado',
  'Pinned Projects': 'Proyectos fijados',
  'Recent Projects': 'Proyectos recientes',
  'Pinned': 'Fijados',
  'Pin {title}': 'Fijar {title}',
  'Unpin {title}': 'Dejar de fijar {title}',
  'Pinned "{title}"': 'Se fijó «{title}»',
  'Unpinned "{title}"': 'Se dejó de fijar «{title}»',
  'Remove {title}': 'Quitar {title}',
  'Removed "{title}"': 'Se quitó «{title}» de la lista',
  'Removed from list': 'Se quitó de la lista',
  'Deleted "{title}"': 'Se eliminó «{title}»',
  'Search projects...': 'Buscar proyectos...',
  'Search recent documents': 'Buscar en los documentos recientes',
  'Clear search': 'Borrar búsqueda',
  'Clear Filter': 'Borrar filtro',
  '{n} file': '{n} archivo',
  '{n} files': '{n} archivos',
  'Your drafting table is clear': 'Tu mesa de dibujo está despejada',
  'Pick a quick-start sheet above or open an existing .ink, .psd, or image file.':
    'Elige una plantilla de inicio rápido arriba o abre un archivo .ink, .psd o una imagen.',
  'No projects matching "{query}"': 'Ningún proyecto coincide con «{query}»',
  'Try a different filename or clear the search filter.':
    'Prueba con otro nombre de archivo o borra el filtro de búsqueda.',
  'Community and project links': 'Enlaces de la comunidad y del proyecto',
  'Community and support links': 'Enlaces de la comunidad y de soporte',
  'Issues': 'Problemas',
  'Discord': 'Discord',
  'Discord Community': 'Comunidad de Discord',
  'Join Ink Studio on Discord': 'Unirse a Ink Studio en Discord',
  'X (Twitter)': 'X (Twitter)',
  'Follow @inkstudio_app on X (Twitter)': 'Seguir a @inkstudio_app en X (Twitter)',
  'GitHub': 'GitHub',
  'GitHub Repository': 'Repositorio de GitHub',
  'Ink Studio on GitHub': 'Ink Studio en GitHub',
  'Website': 'Sitio web',
  'Ink Studio Website': 'Sitio web de Ink Studio',
  'Visit Ink Studio Website': 'Visitar el sitio web de Ink Studio',
  'Report a bug or request a feature on GitHub': 'Informar de un error o pedir una función en GitHub',

  // =========================================================================
  // New Canvas Modal (NewCanvasModal.tsx)
  // =========================================================================
  'Close new canvas dialog': 'Cerrar el diálogo de nuevo lienzo',
  'Close (Esc)': 'Cerrar (Esc)',
  'Document Name': 'Nombre del documento',
  'Dimensions': 'Dimensiones',
  'Width ({unit})': 'Ancho ({unit})',
  'Height ({unit})': 'Alto ({unit})',
  'Aspect ratio locked': 'Relación de aspecto bloqueada',
  'Lock aspect ratio': 'Bloquear la relación de aspecto',
  'Portrait orientation': 'Orientación vertical',
  'Landscape orientation': 'Orientación horizontal',
  'Large canvas ({mp} MP) — may increase memory usage.':
    'Lienzo grande ({mp} MP): puede aumentar el uso de memoria.',
  'Resolution (DPI)': 'Resolución (PPP)',
  'Custom DPI': 'PPP personalizados',
  'Screen': 'Trama',
  'Draft': 'Borrador',
  'Print': 'Impresión',
  'Manga / Hi-Res': 'Manga / alta resolución',
  'Hi-Res': 'Alta resolución',
  'Color Mode': 'Modo de color',
  'Grayscale': 'Escala de grises',
  'Monochrome': 'Monocromo',
  'MONO': 'MONO',
  'Screentone Frequency': 'Frecuencia de tramado',
  'Pick custom background color': 'Elegir un color de fondo personalizado',
  'Custom background color picker': 'Selector de color de fondo personalizado',
  'Custom background hex color': 'Color de fondo personalizado en hexadecimal',
  'to create': 'para crear',
  'Create Canvas': 'Crear lienzo',

  // New Canvas presets, tabs & swatches
  'Illustration': 'Ilustración',
  'Manga': 'Manga',
  'Illustration & Screen': 'Ilustración y pantalla',
  'Commercial Manga & Print': 'Manga comercial e impresión',
  '--Shueisha--': '--Shueisha--',
  'Webtoon & Mobile': 'Webtoon y móvil',
  'Full HD (1080p)': 'Full HD (1080p)',
  '4K Ultra HD': '4K Ultra HD',
  'A4 Print (300 DPI)': 'A4 para impresión (300 PPP)',
  'Square (1:1)': 'Cuadrado (1:1)',
  'Classic Photo (3:2)': 'Foto clásica (3:2)',
  'Ultrawide (21:9)': 'Ultrapanorámico (21:9)',
  'Shueisha A (Shonen Jump)': 'Shueisha A (Shonen Jump)',
  'Shueisha B (Young Jump)': 'Shueisha B (Young Jump)',
  'Manga B5 Commercial': 'Manga B5 comercial',
  'Manga B5 Draft': 'Manga B5 borrador / web',
  'Webtoon Episode': 'Episodio de Webtoon',
  'Mobile Story (9:16)': 'Historia móvil (9:16)',
  'Custom Size': 'Tamaño personalizado',
  'White': 'Blanco',
  'Warm': 'Cálido',
  'Dark': 'Oscuro',
  'Black': 'Negro',

  // =========================================================================
  // Resize Canvas Modal & Overlay (ResizeCanvasModal.tsx, CanvasResizeOverlay.tsx)
  // =========================================================================
  'Resize Canvas': 'Cambiar tamaño del lienzo',
  'Apply Crop & Resize': 'Aplicar recorte y cambio de tamaño',
  'Apply Resize / Crop (Enter)': 'Aplicar cambio de tamaño / recorte (Enter)',
  'Drag to move panel · Double-click to reset position':
    'Arrastra para mover el panel · doble clic para restablecer la posición',
  'Collapse panel': 'Contraer panel',
  'Hide panel while cropping on canvas': 'Ocultar el panel mientras se recorta en el lienzo',
  'Canvas Bounds': 'Límites del lienzo',
  'Scale Content': 'Escalar contenido',
  'Crop or expand directly on canvas without distorting pixels.':
    'Recorta o amplía directamente en el lienzo sin deformar los píxeles.',
  'Resamples and scales all artwork to new dimensions.':
    'Remuestrea y escala todo el dibujo a las nuevas dimensiones.',
  'Current': 'Actual',
  'New Dimensions': 'Nuevas dimensiones',
  'Width (px)': 'Ancho (px)',
  'Height (px)': 'Alto (px)',
  'Swap Width and Height': 'Intercambiar ancho y alto',
  'Swap Width and Height (Landscape ⇄ Portrait)': 'Intercambiar ancho y alto (horizontal ⇄ vertical)',
  'Keep Aspect Ratio': 'Mantener la relación de aspecto',
  'Ratio Free': 'Relación libre',
  'Keep aspect ratio locked (Shift also locks while dragging)':
    'Mantiene bloqueada la relación de aspecto (Shift también la bloquea al arrastrar)',
  'Aspect ratio free (hold Shift while dragging handles to lock)':
    'Relación de aspecto libre (mantén Shift al arrastrar los tiradores para bloquearla)',
  'Free': 'Libre',
  'Crop Frame & Anchor': 'Marco de recorte y anclaje',
  'Custom Crop': 'Recorte personalizado',
  'Drag handles on canvas to crop or expand. Drag inside to move, or drag outside to draw a new crop.':
    'Arrastra los tiradores del lienzo para recortar o ampliar. Arrastra dentro para mover y fuera para dibujar un recorte nuevo.',
  'Crop X (px)': 'Recorte X (px)',
  'Crop Y (px)': 'Recorte Y (px)',
  'Reset crop box to current canvas dimensions': 'Restablecer el marco de recorte al tamaño actual del lienzo',
  'Reset crop frame to original canvas': 'Restablecer el marco de recorte al lienzo original',
  'Cycle crop composition guide grid': 'Cambiar la cuadrícula de composición del recorte',
  'Grid: {mode}': 'Cuadrícula: {mode}',
  'Crop guide: {mode} (click to cycle)': 'Guía de recorte: {mode} (haz clic para cambiar)',
  'Thirds': 'Tercios',
  'Golden': 'Áurea',
  'Rule of Thirds': 'Regla de los tercios',
  'Golden Ratio': 'Proporción áurea',
  'No Grid': 'Sin cuadrícula',
  'Snap crop frame to active selection bounds': 'Ajustar el marco de recorte a la selección activa',
  'Manual DPI:': 'PPP manuales:',
  'Ratio:': 'Relación:',
  'Top Center': 'Arriba centro',
  'Middle Left': 'Centro izquierda',
  'Middle Right': 'Centro derecha',
  'Bottom Center': 'Abajo centro',
  'Drag to reposition canvas frame · Double-click to apply':
    'Arrastra para recolocar el marco del lienzo · doble clic para aplicar',
  'Resample': 'Remuestrear',
  'Resize': 'Cambiar tamaño',
  'Show Panel': 'Mostrar panel',
  'Show Resize Canvas settings panel': 'Mostrar el panel de ajustes del tamaño del lienzo',
  'Hide Resize Canvas settings panel': 'Ocultar el panel de ajustes del tamaño del lienzo',

  // =========================================================================
  // Delete / Close / Confirm / First-Time Modals
  // =========================================================================
  'Delete Document': 'Eliminar documento',
  'Select action': 'Seleccionar acción',
  'Remove from Recent List': 'Quitar de la lista de recientes',
  'Removes entry from the studio. Keeps the file intact on disk.':
    'Quita la entrada del estudio, pero mantiene el archivo intacto en el disco.',
  'Permanently Delete from Disk': 'Eliminar permanentemente del disco',
  'Erases file permanently from storage. Cannot be undone.':
    'Borra el archivo del almacenamiento de forma permanente. No se puede deshacer.',
  'Cancel (Esc)': 'Cancelar (Esc)',
  'Confirm changes...': 'Confirmar cambios...',
  'Cancel close': 'Cancelar el cierre',
  'There are {count} canvases with unsaved changes.':
    'Hay {count} lienzos con cambios sin guardar.',
  'Do you want to confirm these changes before closing?':
    '¿Quieres confirmar estos cambios antes de cerrar?',
  '{name} has been changed. Do you want to save it?':
    '«{name}» ha cambiado. ¿Quieres guardarlo?',
  'Are you sure you want to close Ink Studio?': '¿Seguro que quieres cerrar Ink Studio?',
  "Don't show this message again": 'No volver a mostrar este mensaje',
  'Discard changes': 'Descartar cambios',
  'Do Not Save': 'No guardar',
  'Artist Profile': 'Perfil del artista',
  'Display Name': 'Nombre visible',
  'Artist': 'Artista',
  'Configures session metadata. Editable anytime in Preferences.':
    'Configura los metadatos de la sesión. Puedes editarlos en cualquier momento en Preferencias.',

  // =========================================================================
  // Crash Recovery Modal (CrashRecoveryModal.tsx)
  // =========================================================================
  'Restore Unsaved Session': 'Restaurar la sesión sin guardar',
  'WAL Protected': 'Protegido por WAL',
  'Close recovery dialog': 'Cerrar el diálogo de recuperación',
  'Ink Studio detected an unexpected shutdown. Your progress can be restored from the recovery journal below.':
    'Ink Studio detectó un cierre inesperado. Puedes recuperar tu progreso desde el diario de recuperación que aparece abajo.',
  'Sessions': 'Sesiones',
  'Session {n}': 'Sesión {n}',
  'Untitled Document': 'Documento sin título',
  'Document preview': 'Vista previa del documento',
  'No Snapshot Preview': 'Sin vista previa de la instantánea',
  'Canvas Size': 'Tamaño del lienzo',
  'Resolution': 'Resolución',
  'Layer Tree': 'Árbol de capas',
  '{n} Layer': '{n} capa',
  '{n} Layers': '{n} capas',
  'Terminated At': 'Hora de cierre',
  'Unknown': 'Desconocido',
  'Previous PID': 'PID anterior',
  'WAL journal entries intact': 'Las entradas del diario WAL están intactas',
  'Discard All Sessions': 'Descartar todas las sesiones',
  'Discard All Sessions ({count})': 'Descartar todas las sesiones ({count})',
  'Permanently discard all unsaved sessions': 'Descartar permanentemente todas las sesiones sin guardar',
  'Permanently discard all {count} unsaved sessions':
    'Descartar permanentemente las {count} sesiones sin guardar',
  'Discarding All...': 'Descartando todo...',
  'Discard & Start Fresh': 'Descartar y empezar de cero',
  'Discarding...': 'Descartando...',
  'Restore Session': 'Restaurar sesión',
  'Restoring Canvas...': 'Restaurando el lienzo...',
  'colorMode::color': 'Color',
  'colorMode::grayscale': 'Escala de grises',
  'colorMode::monochrome': 'Monocromo',

  // =========================================================================
  // About Modal, Update Modal, Update Toast, Changelog & Updater Service
  // =========================================================================
  'About Ink Studio': 'Acerca de Ink Studio',
  'Close about dialog': 'Cerrar el diálogo Acerca de',
  "Drawing software that doesn't charge you rent.": 'Software de dibujo que no te cobra un alquiler.',
  "Built by Sora because paying a monthly subscription just to draw lines on a screen got old. It opens PSD and CSP files, loads .sut brushes, handles layers, manga tools, and multiplayer, and mostly behaves itself when you aren't looking.":
    'Lo creó Sora porque pagar una suscripción mensual solo para dibujar líneas en una pantalla ya cansaba. Abre archivos PSD y CSP, carga pinceles .sut, gestiona capas, herramientas de manga y multijugador, y casi siempre se porta bien cuando no lo estás mirando.',
  'No accounts, no telemetry, no forced AI slop, no cloud launcher eating your RAM. Hit Ctrl+S anyway. All software is held together by spite and duct tape.':
    'Sin cuentas, sin telemetría, sin IA de relleno impuesta y sin un lanzador en la nube que se coma tu RAM. Aun así, pulsa Ctrl+S. Todo el software se sostiene con terquedad y cinta adhesiva.',
  'Build': 'Compilación',
  'Desktop': 'Escritorio',
  'Web': 'Web',
  'License': 'Licencia',
  '3D Skeleton': 'Esqueleto 3D',
  'modified': 'modificado',
  'Stack': 'Tecnologías',
  "What's New in v{version}": 'Novedades de la versión v{version}',
  'Updates': 'Actualizaciones',
  'Check for Ink Studio updates': 'Buscar actualizaciones de Ink Studio',
  'Report a Bug': 'Informar de un error',
  'Copy version info': 'Copiar la información de versión',
  'Copied': 'Copiado',
  'Copied version info': 'Se copió la información de versión',
  'Failed to copy version info': 'No se pudo copiar la información de versión',
  '© 2026 Sora · Provided as-is, no warranty.': '© 2026 Sora · Se ofrece tal cual, sin garantía.',

  // Changelog headings
  'changelog::New': 'Novedades',
  'changelog::Improvements': 'Mejoras',
  'changelog::Bug Fixes': 'Correcciones de errores',
  'changelog::Other': 'Otros',
  'changelog::Added': 'Añadido',
  'changelog::Changed': 'Cambiado',
  'changelog::Fixed': 'Corregido',
  'changelog::Changes': 'Cambios',
  'changelog::Fixes': 'Correcciones',

  // Update Modal & Toast & Updater Service
  'Software Update': 'Actualización de software',
  'Version Update': 'Actualización de versión',
  'Close update modal': 'Cerrar el diálogo de actualización',
  'Checking for updates...': 'Buscando actualizaciones...',
  'Current version: v{version}': 'Versión actual: v{version}',
  'Ink Studio is up to date': 'Ink Studio está actualizado',
  'v{version} is the latest available version.': 'v{version} es la última versión disponible.',
  'Check Again': 'Comprobar de nuevo',
  'Release Notes': 'Notas de la versión',
  'Bug fixes and performance improvements.': 'Correcciones de errores y mejoras de rendimiento.',
  'Skip This Version': 'Omitir esta versión',
  'Later': 'Más tarde',
  'Download & Install': 'Descargar e instalar',
  'Confirm Restart Before Installing': 'Confirmar el reinicio antes de instalar',
  'Active Work Detected': 'Hay trabajo activo',
  'You have unsaved changes and an active multiplayer session — save your work before installing, because Ink Studio will restart.':
    'Tienes cambios sin guardar y una sesión multijugador activa. Guarda tu trabajo antes de instalar, porque Ink Studio se reiniciará.',
  'You have unsaved changes — save your work before installing, because Ink Studio will restart.':
    'Tienes cambios sin guardar. Guarda tu trabajo antes de instalar, porque Ink Studio se reiniciará.',
  'You have an active multiplayer session — save your work before installing, because Ink Studio will restart.':
    'Tienes una sesión multijugador activa. Guarda tu trabajo antes de instalar, porque Ink Studio se reiniciará.',
  'Save First': 'Guardar primero',
  'Install & Restart Anyway': 'Instalar y reiniciar de todos modos',
  'Downloading update...': 'Descargando la actualización...',
  'Installing update & restarting...': 'Instalando la actualización y reiniciando...',
  'Please keep Ink Studio open until the update completes.':
    'Mantén Ink Studio abierto hasta que termine la actualización.',
  'Update check failed': 'No se pudo comprobar la actualización',
  'Unable to reach the update server.': 'No se pudo conectar con el servidor de actualizaciones.',
  'Installed version: v{version}': 'Versión instalada: v{version}',
  'Retry': 'Reintentar',
  'Update Available': 'Actualización disponible',
  'A new version of Ink Studio is ready to install':
    'Hay una nueva versión de Ink Studio lista para instalar',
  'View & Install': 'Ver e instalar',
  'Dismiss update notification': 'Cerrar la notificación de actualización',
  'Dismiss notification': 'Cerrar la notificación',
  'Update v{version} is available': 'La actualización v{version} está disponible',
  'Unable to check for updates': 'No se pudo comprobar si hay actualizaciones',
  'Update check failed: {message}': 'No se pudo comprobar la actualización: {message}',
  'No pending update found. Please check for updates again.':
    'No se encontró ninguna actualización pendiente. Vuelve a comprobar si hay actualizaciones.',
  'Update installed — please restart Ink Studio to apply it':
    'Actualización instalada: reinicia Ink Studio para aplicarla',
  'Failed to download and install update': 'No se pudo descargar e instalar la actualización',
  'Update failed: {message}': 'La actualización falló: {message}',

  // =========================================================================
  // Focus Mode HUDs (src/components/focus/*)
  // =========================================================================
  'Focus Mode HUD Settings': 'Ajustes del HUD del modo enfoque',
  'Focus Mode HUD Options': 'Opciones del HUD del modo enfoque',
  'Focus Mode HUDs': 'HUD del modo enfoque',
  'Customize Focus Mode HUDs': 'Personalizar los HUD del modo enfoque',
  'Close Focus HUD Options': 'Cerrar las opciones del HUD de enfoque',
  'Atelier HUD': 'HUD de atelier',
  'Pure Canvas': 'Lienzo puro',
  'Tool Rail': 'Barra de herramientas',
  'Brush Sliders HUD': 'HUD de deslizadores del pincel',
  'Quick Action Dock': 'Acople de acciones rápidas',
  'Floating Color Wheel': 'Círculo cromático flotante',
  'Hide Top Header Bar': 'Ocultar la barra de encabezado superior',
  'Auto-Fade While Drawing': 'Atenuar automáticamente al dibujar',
  'Reset HUD Positions': 'Restablecer las posiciones del HUD',
  'Focus HUD positions reset': 'Se restablecieron las posiciones del HUD de enfoque',
  'Exit Focus': 'Salir del enfoque',
  'Exit Focus Mode (Tab)': 'Salir del modo de concentración (Tab)',

  // Focus Tool Rail
  'Focus Tool Rail': 'Barra de herramientas de enfoque',
  'Drag to move Tool Rail · Double-click to snap back':
    'Arrastra para mover la barra de herramientas · doble clic para volver a su sitio',
  'Brush (B)': 'Pincel (B)',
  'Eraser (E)': 'Borrador (E)',
  'Eyedropper (I)': 'Cuentagotas (I)',
  'Fill (G)': 'Rellenar (G)',
  'Gradient (Shift+G)': 'Degradado (Shift+G)',
  'Marquee (M)': 'Marco (M)',
  'Lasso (L)': 'Lazo (L)',
  'Bézier Pen (P)': 'Pluma Bézier (P)',
  'Shapes (U)': 'Formas (U)',
  'Liquify (J)': 'Licuar (J)',
  'Retouch (S)': 'Retocar (S)',
  'Transform (Ctrl+T)': 'Transformar (Ctrl+T)',
  'Primary: {color}': 'Principal: {color}',
  'Primary color swatch': 'Muestra de color principal',
  'Secondary: {color} (X to swap)': 'Secundario: {color} (X para intercambiar)',
  'Swap colors': 'Intercambiar colores',

  // Focus Brush Sliders HUD
  'Focus Brush Controls': 'Controles del pincel de enfoque',
  'Drag to move Brush Controls · Double-click to snap back':
    'Arrastra para mover los controles del pincel · doble clic para volver a su sitio',
  'Expand Brush Controls': 'Expandir los controles del pincel',
  'Collapse Brush Controls': 'Contraer los controles del pincel',
  'Brush Opacity': 'Opacidad del pincel',
  'Brush Flow': 'Flujo del pincel',
  'Flow / Ink': 'Flujo / tinta',
  'Tool Strength': 'Intensidad de la herramienta',
  'Undo (Ctrl+Z)': 'Deshacer (Ctrl+Z)',
  'Redo (Ctrl+Y)': 'Rehacer (Ctrl+Y)',
  'Brush Tool': 'Herramienta pincel',
  'Eraser Tool': 'Herramienta borrador',

  // Focus Quick Action Dock
  'Focus Quick Actions': 'Acciones rápidas de enfoque',
  'Drag to move Quick Action Dock · Double-click to recenter':
    'Arrastra para mover el acople de acciones rápidas · doble clic para recentrarlo',
  'Customize Quick Action Dock': 'Personalizar el acople de acciones rápidas',
  'Customize Focus Quick Actions': 'Personalizar las acciones rápidas de enfoque',
  'Customize Quick Actions': 'Personalizar las acciones rápidas',
  'Reset to default focus actions': 'Restablecer las acciones de enfoque predeterminadas',
  'Close customize popover': 'Cerrar la ventana de personalización',
  'Active ({count})': 'Activas ({count})',
  'Move left': 'Mover a la izquierda',
  'Move right': 'Mover a la derecha',
  'Right Side Buttons': 'Botones de la derecha',
  'Available Commands': 'Comandos disponibles',

  // Focus Floating Color Card
  'Focus Color Wheel': 'Círculo cromático de enfoque',
  'Drag to move Color Wheel · Double-click to snap back':
    'Arrastra para mover el círculo cromático · doble clic para volver a su sitio',
  'Expand Color Wheel': 'Expandir el círculo cromático',
  'Collapse Color Wheel': 'Contraer el círculo cromático',
  'Hide Floating Color Wheel': 'Ocultar el círculo cromático flotante',
  'Hide Color Wheel in Focus Mode': 'Ocultar el círculo cromático en el modo enfoque',
  'Primary Color: {color}': 'Color principal: {color}',
  'Select Primary Color': 'Seleccionar el color principal',
  'Secondary Color: {color}': 'Color secundario: {color}',
  'Select Secondary Color': 'Seleccionar el color secundario',
  'Swap Primary & Secondary Colors (X)': 'Intercambiar los colores principal y secundario (X)',
  'Pick recent color {color}': 'Elegir el color reciente {color}',

  // =========================================================================
  // Canvas Viewport HUD (CanvasViewportHud.tsx)
  // =========================================================================
  'Size {size}px': 'Tamaño {size}px',
  'Hard {value}%': 'Dureza {value}%',
  'Quick Palette': 'Paleta rápida',
  'Drop 3D model (.glb, .gltf, .obj) to load':
    'Suelta un modelo 3D (.glb, .gltf, .obj) para cargarlo',
  'Drop image to import as layer': 'Suelta una imagen para importarla como capa',
  'Drop 3D model (.glb, .gltf, .obj) or image':
    'Suelta un modelo 3D (.glb, .gltf, .obj) o una imagen',

  // =========================================================================
  // Document Lifecycle, App Close, File Dialogs, Save Manager & External Drop
  // =========================================================================
  'Failed to close window': 'No se pudo cerrar la ventana',
  'File': 'Archivo',
  'Save dialog is not available in this environment':
    'El diálogo de guardado no está disponible en este entorno',
  'Save dialog was not available': 'El diálogo de guardado no estaba disponible',
  'Export Image As': 'Exportar imagen como',
  'Ink Studio & Image Files': 'Archivos de Ink Studio e imágenes',
  'Ink Studio Project': 'Proyecto de Ink Studio',
  'Ink Studio Project (*.ink)': 'Proyecto de Ink Studio (*.ink)',
  'Photoshop Document with Layers': 'Documento de Photoshop con capas',
  'Photoshop Document with Layers (*.psd)': 'Documento de Photoshop con capas (*.psd)',
  'PNG Image': 'Imagen PNG',
  'PNG Image (*.png)': 'Imagen PNG (*.png)',
  'JPEG Image': 'Imagen JPEG',
  'JPEG Image (*.jpg, *.jpeg)': 'Imagen JPEG (*.jpg, *.jpeg)',
  'WebP Image': 'Imagen WebP',
  'WebP Image (*.webp)': 'Imagen WebP (*.webp)',
  'Encoding {format}...': 'Codificando en {format}...',
  'Export complete': 'Exportación completada',
  'Legacy .sora format is read-only. Save as .ink instead.':
    'El formato antiguo .sora es de solo lectura. Guarda mejor como .ink.',
  'No valid file handle or disk path to save to': 'No hay ningún identificador de archivo ni ruta de disco válidos para guardar',
  'Write permission denied for file handle': 'Permiso de escritura denegado para el identificador de archivo',

  // .ink Serialization & Parsing (inkSerialize.ts, inkParse.ts)
  'Preparing project metadata...': 'Preparando los metadatos del proyecto...',
  'Generating preview thumbnail...': 'Generando la miniatura de vista previa...',
  'Saving tiles ({done}/{total})...': 'Guardando mosaicos ({done}/{total})...',
  'Saving layer masks ({done}/{total})...': 'Guardando las máscaras de capa ({done}/{total})...',
  'Saving time-lapse frames ({done}/{total})...':
    'Guardando los fotogramas del time-lapse ({done}/{total})...',
  'Finalizing .ink archive...': 'Finalizando el archivo .ink...',
  'Saved successfully': 'Guardado correctamente',
  'Invalid .ink project: expected binary ZIP container':
    'Proyecto .ink no válido: se esperaba un contenedor ZIP binario',
  'Unpacking {label} container...': 'Desempaquetando el contenedor {label}...',
  'Unsafe archive path in {label} file: "{name}"':
    'Ruta de archivo insegura en el archivo {label}: «{name}»',
  'Invalid {label} project: missing manifest.json':
    'Proyecto {label} no válido: falta manifest.json',
  'Invalid {label} project: manifest.json exceeds size limit':
    'Proyecto {label} no válido: manifest.json supera el límite de tamaño',
  'Invalid {label} dimensions: {width}x{height}':
    'Dimensiones no válidas del proyecto {label}: {width}×{height}',
  'Invalid {label} manifest: missing layers array':
    'Manifiesto {label} no válido: falta la matriz «layers»',
  'Invalid {label} project: tile count {count} exceeds limit':
    'Proyecto {label} no válido: el número de mosaicos ({count}) supera el límite',
  'Invalid tile coordinates in {label} archive: {path}':
    'Coordenadas de mosaico no válidas en el archivo {label}: {path}',
  'Loading tiles ({done}/{total})...': 'Cargando mosaicos ({done}/{total})...',
  'Invalid {label} project: time-lapse frame count {count} exceeds limit':
    'Proyecto {label} no válido: el número de fotogramas de time-lapse ({count}) supera el límite',
  'Unsafe time-lapse frame path in {label} archive: "{path}"':
    'Ruta de fotograma de time-lapse insegura en el archivo {label}: «{path}»',
  'Invalid {label} project: time-lapse frame "{path}" exceeds 8 MB size limit':
    'Proyecto {label} no válido: el fotograma de time-lapse «{path}» supera el límite de 8 MB',
  'Loading time-lapse frames ({done}/{total})...':
    'Cargando los fotogramas del time-lapse ({done}/{total})...',
  'Project loaded': 'Proyecto cargado',

  // Document Lifecycle Manager toasts, progress & dialogs
  'layer': 'capa',
  'Kept collaborators\' changes on {count} overlapping tile(s)': 'Se conservaron los cambios de otros participantes en {count} mosaico(s) superpuestos',
  'Viewers have read-only access': 'Los espectadores tienen acceso de solo lectura',
  'Cannot delete the only raster layer': 'No se puede eliminar la única capa de mapa de bits',
  'Deleted layer "{name}"': 'Se eliminó la capa «{name}»',
  'Copied layer "{name}"': 'Se copió la capa «{name}»',
  'Clipboard is empty': 'El portapapeles está vacío',
  'Pasted into "{name}"': 'Se pegó en «{name}»',
  'Paste "{name}"': 'Pegar «{name}»',
  'Pasted "{name}" from file': 'Se pegó «{name}» desde un archivo',
  'Paste Image Failed': 'No se pudo pegar la imagen',
  'Failed to paste image from file: {error}': 'No se pudo pegar la imagen desde el archivo: {error}',
  'Switched to {name}': 'Se cambió a «{name}»',
  'Created {name}': 'Se creó «{name}»',
  'Crop / Resize Canvas ({width} × {height})': 'Recortar / cambiar tamaño del lienzo ({width} × {height})',
  'Resize Canvas ({width} × {height})': 'Cambiar tamaño del lienzo ({width} × {height})',
  'Canvas resized to {width} × {height} px': 'Lienzo redimensionado a {width} × {height} px',
  'Saved to {name}': 'Se guardó en «{name}»',
  'Saved as {name}': 'Se guardó como «{name}»',
  'Save Failed': 'No se pudo guardar',
  'Failed to save file.': 'No se pudo guardar el archivo.',
  'Exported image to {name}': 'Se exportó la imagen a «{name}»',
  'Export Failed': 'No se pudo exportar',
  'Failed to export image.': 'No se pudo exportar la imagen.',
  'Loading {name}...': 'Cargando «{name}»...',
  'Importing Brush: {name}...': 'Importando pincel: {name}...',
  'Imported brush "{name}"': 'Pincel "{name}" importado',
  'Failed to import brush file.': 'No se pudo importar el archivo de pincel.',
  'Importing Color Set: {name}...': 'Importando el conjunto de color «{name}»...',
  'Imported color set "{name}" ({count} colors)':
    'Se importó el conjunto de color «{name}» ({count} colores)',
  'Failed to import color set file.': 'No se pudo importar el archivo de conjunto de color.',
  'Importing 3D model "{name}" into 3D stage...':
    'Importando el modelo 3D «{name}» al escenario 3D...',
  'Migrating time-lapse to local storage ({count} frame)...':
    'Migrando el time-lapse al almacenamiento local ({count} fotograma)...',
  'Migrating time-lapse to local storage ({count} frames)...':
    'Migrando el time-lapse al almacenamiento local ({count} fotogramas)...',
  'Migrating time-lapse to local storage ({done}/{total})...':
    'Migrando el time-lapse al almacenamiento local ({done}/{total})...',
  'Opened {name}': 'Se abrió «{name}»',
  'Opened {name} — time-lapse resumed': 'Se abrió «{name}»: time-lapse reanudado',
  'Opened {name} — time-lapse resumed ({count} frames)':
    'Se abrió «{name}»: time-lapse reanudado ({count} fotogramas)',
  'Migrated legacy {name} (read-only) — save as .ink':
    'Se cargó el formato antiguo «{name}» (solo lectura): guarda como .ink',
  'Imported "{name}" (Notice: {notice})': 'Se importó «{name}» (aviso: {notice})',
  'Imported "{name}" with {count} CSP import notices — check inspector':
    'Se importó «{name}» con {count} avisos de importación de CSP: revisa el inspector',
  'Could Not Open File': 'No se pudo abrir el archivo',
  'Could not open "{name}".': 'No se pudo abrir «{name}».',
  'Unsupported or corrupted file.': 'Archivo no compatible o dañado.',
  'File could not be read.': 'No se pudo leer el archivo.',
  'Permission denied to open "{title}"': 'Permiso denegado para abrir «{title}»',
  'Cannot reopen "{title}" directly — select the file to open':
    'No se puede volver a abrir «{title}» directamente: selecciona el archivo que quieres abrir',
  'Session restored from crash': 'Sesión restaurada tras el cierre inesperado',
  'Restored "{name}" ({strokes} strokes, {mutations} mutations recovered)':
    'Se restauró «{name}» ({strokes} trazos y {mutations} cambios recuperados)',
  'Recovery Failed': 'No se pudo recuperar',
  'Failed to restore crashed session.': 'No se pudo restaurar la sesión del cierre inesperado.',
  'Crashed session discarded': 'Sesión del cierre inesperado descartada',
  'Discarded all {count} crashed sessions':
    'Se descartaron las {count} sesiones del cierre inesperado',
  'Discarded {discarded} of {total} crashed sessions':
    'Se descartaron {discarded} de {total} sesiones del cierre inesperado',
  'Page reload blocked to protect unsaved artwork':
    'Recarga de página bloqueada para proteger el trabajo sin guardar',
  'Page reload is disabled in Ink Studio': 'La recarga de página está deshabilitada en Ink Studio',

  // External File Drop (useExternalFileDrop.ts)
  ', ': ', ',
  '{count} skipped': '{count} omitidos',
  'max {max} per drop': 'máximo {max} por arrastre',
  'Imported {count} image as layer': 'Se importó {count} imagen como capa',
  'Imported {count} image as layer ({notes})':
    'Se importó {count} imagen como capa ({notes})',
  'Imported {count} images as layers': 'Se importaron {count} imágenes como capas',
  'Imported {count} images as layers ({notes})':
    'Se importaron {count} imágenes como capas ({notes})',
  'Imported "{name}" as layer': 'Se importó «{name}» como capa',
  '3D model exceeds 250 MB limit.': 'El modelo 3D supera el límite de 250 MB.',
  'Image exceeds 100 MB limit.': 'La imagen supera el límite de 100 MB.',
  'Failed to read dropped 3D model file.': 'No se pudo leer el archivo de modelo 3D arrastrado.',
  'Failed to import dropped 3D model.': 'No se pudo importar el modelo 3D arrastrado.',
  'Failed to read dropped image file.': 'No se pudo leer el archivo de imagen arrastrado.',
  'Failed to import dropped image.': 'No se pudo importar la imagen arrastrada.',
  'Unsupported file type. Drop .glb, .gltf, .obj 3D models or PNG, JPG, WebP, GIF, BMP, SVG images.':
    'Tipo de archivo no compatible. Suelta modelos 3D .glb, .gltf u .obj, o imágenes PNG, JPG, WebP, GIF, BMP o SVG.',
  'Unsupported file type. Drop a .glb, .gltf, or .obj 3D model.':
    'Tipo de archivo no compatible. Suelta un modelo 3D .glb, .gltf u .obj.',
  'Unsupported file type. Drop PNG, JPG, WebP, GIF, BMP, or SVG images.':
    'Tipo de archivo no compatible. Suelta imágenes PNG, JPG, WebP, GIF, BMP o SVG.',

  // Contextual homonym disambiguations
  'dpiPreset::Screen': 'Para pantalla',
  'aspectRatio::Free': 'Libre',
  // Dock panel shortcuts & Focus Mode floating windows
  'Show in Focus Mode': 'Mostrar en modo enfoque',
  'Keep this window on screen while Focus Mode hides the other palettes': 'Mantiene esta ventana visible mientras el modo enfoque oculta las demás paletas',
  'Assign Shortcut...': 'Asignar atajo...',
  'Panel Shortcut': 'Atajo del panel',
  'Show/Hide Panel': 'Mostrar/ocultar panel',
  '{panel} panel hidden': 'Panel {panel} oculto',
  '{panel} panel shown': 'Panel {panel} visible',
  'Panels': 'Paneles',
  'Hide the panel, or bring it back where it was': 'Oculta el panel o lo devuelve a donde estaba',
  'Show/Hide Tool Panel': 'Mostrar/ocultar panel de herramientas',
  'Show/Hide Sub Tool Panel': 'Mostrar/ocultar panel de subherramientas',
  'Show/Hide Tool Property Panel': 'Mostrar/ocultar panel de propiedades de la herramienta',
  'Show/Hide Brush Size Panel': 'Mostrar/ocultar panel de tamaño del pincel',
  'Show/Hide Navigator Panel': 'Mostrar/ocultar panel de navegador',
  'Show/Hide References Panel': 'Mostrar/ocultar panel de referencias',
  'Show/Hide 3D Studio Panel': 'Mostrar/ocultar panel de estudio 3D',
  'Show/Hide Info Panel': 'Mostrar/ocultar panel de información',
  'Show/Hide Color Wheel Panel': 'Mostrar/ocultar panel de círculo cromático',
  'Show/Hide Color Sliders Panel': 'Mostrar/ocultar panel de deslizadores de color',
  'Show/Hide Color Sets Panel': 'Mostrar/ocultar panel de conjuntos de colores',
  'Show/Hide Color History Panel': 'Mostrar/ocultar panel de historial de colores',
  'Show/Hide Layer Panel': 'Mostrar/ocultar panel de capas',
  'Show/Hide History Panel': 'Mostrar/ocultar panel de historial',
  'Show/Hide Quick Access Panel': 'Mostrar/ocultar panel de acceso rápido',
  'Show/Hide Auto Action Panel': 'Mostrar/ocultar panel de acciones automáticas',
  // --- TASK-210: web OPFS catalog / lock-conflict / save-deferred / quota / backup ---
  'Saved Documents': 'Documentos guardados',
  'Import Backup': 'Importar copia',
  'Storage is {pct}% full — consider exporting a backup.':
    'El almacenamiento está al {pct}% — considera exportar una copia.',
  'No saved documents yet — create or open one and it will be kept here.':
    'Aún no hay documentos guardados — crea o abre uno y se guardará aquí.',
  'Rename document': 'Renombrar documento',
  'Renamed "{title}"': '"{title}" renombrado',
  'Rename failed — the document may be open in another tab':
    'Error al renombrar — el documento puede estar abierto en otra pestaña',
  'Delete "{title}"? This cannot be undone.': '¿Eliminar "{title}"? Esto no se puede deshacer.',
  'Exported backup "{title}"': 'Copia exportada "{title}"',
  'Backup export failed': 'Error al exportar la copia',
  'Imported backup "{title}"': 'Copia importada "{title}"',
  'Backup import failed — the file may be corrupt':
    'Error al importar la copia — el archivo puede estar dañado',
  'Opening saved documents is not available here':
    'Abrir documentos guardados no está disponible aquí',
  'This document is open in another tab — changes saved locally when possible':
    'Este documento está abierto en otra pestaña — los cambios se guardan localmente cuando sea posible',
  'This document is open in another tab — rename not saved':
    'Este documento está abierto en otra pestaña — no se guardó el renombrado',
  'Save deferred — the raster could not be serialized. Your changes are kept in the recovery log; please retry.':
    'Guardado aplazado — no se pudo serializar el ráster. Tus cambios se conservan en el registro de recuperación; inténtalo de nuevo.',
  'This saved document has no raster snapshot to open':
    'Este documento guardado no tiene una instantánea ráster para abrir',
  // 'Rename' + 'Delete' live in common.ts (Cambiar nombre / Eliminar) — not
  // redefined here to avoid cross-domain value conflicts.
  'Backup': 'Copia de seguridad',
  'Menus': 'Menús',
  'Cmds': 'Com.',
  'Command': 'Comando',
  'No shortcuts. Click Edit to add menus, panels, tools, commands, brushes, or colors.': 'No hay accesos directos. Haz clic en Editar para añadir menús, paneles, herramientas, comandos, pinceles o colores.',
  'Search menus, panels, tools...': 'Buscar menús, paneles, herramientas...',
  'Clear Search': 'Borrar búsqueda',
  'No matching items': 'No hay elementos coincidentes',
  'No menu commands available': 'No hay comandos de menú disponibles',
  'Retouch / Blend': 'Retoque / Fusión',
  'Pen / Vector': 'Pluma / Vector',
  'Symm': 'Sim.',
  'View Mirror is active — click to reset view flip': 'El reflejo de la vista está activo. Haz clic para restablecer el volteo',
  'Flip H+V': 'Voltear H+V',
  'Live Value Check (B/W) is active — click or press Shift+Y to return to Color': 'La comprobación de valores (B/N) está activa. Haz clic o pulsa Shift+Y para volver al color',
  'Toggle Symmetry Ruler': 'Activar/desactivar regla de simetría',
  'Symmetry Ruler: ON ({mode}) — Click to disable': 'Regla de simetría: activada ({mode}). Haz clic para desactivarla',
  'Quadrant': 'Cuadrantes',
  'Kaleidoscope': 'Caleidoscopio',
  'Size on Screen': 'Tamaño en pantalla',
  'Scale brush size with zoom so it appears constant on screen': 'Ajusta el tamaño del pincel con el zoom para que se mantenga constante en pantalla',
};
