import { TranslationDictionary } from '../types';

/** Text that reaches the UI indirectly: history labels, messages from peers, default names. */
export const ES_MESSAGES: TranslationDictionary = {
  // Transform bar
  'Transform Active': 'Transformación activa',
  'Apply or cancel transform to use other tools':
    'Aplica o cancela la transformación para usar otras herramientas',

  // macOS application menu
  'Services': 'Servicios',
  'Hide Ink Studio': 'Ocultar Ink Studio',
  'Hide Others': 'Ocultar otros',
  'Show All': 'Mostrar todo',
  'Quit Ink Studio': 'Salir de Ink Studio',
  'Toggle Full Screen': 'Alternar pantalla completa',

  // macOS shortcut settings
  'Recording shortcut — press any key combo with Cmd, Shift, or Alt (Esc to cancel)':
    'Grabando atajo: pulsa cualquier combinación con Cmd, Shift o Alt (Esc para cancelar)',
  'Click any key badge to rebind. Supports Cmd, Shift, and Alt — including direct shortcuts for custom sub tools & groups.':
    'Haz clic en cualquier tecla para reasignarla. Admite Cmd, Shift y Alt, también en atajos directos para subherramientas y grupos personalizados.',
  '⌘ Cmd, ⌥ Option = Alt · Click any key to inspect or rebind':
    '⌘ Cmd, ⌥ Option = Alt · Haz clic en cualquier tecla para inspeccionar o cambiar',

  // Canvas navigation toasts
  'View Fit ({percent})': 'Vista ajustada ({percent})',

  // History labels (undo / redo toasts)
  'Add Perspective Ruler': 'Agregar regla de perspectiva',
  'Remove Perspective Ruler': 'Eliminar regla de perspectiva',
  'Edit Perspective Ruler': 'Editar regla de perspectiva',
  'Enable Straight Ruler': 'Activar regla recta',
  'Disable Straight Ruler': 'Desactivar regla recta',
  'Remove Straight Ruler': 'Eliminar regla recta',
  'Edit Straight Ruler': 'Editar regla recta',
  'Edit Layer': 'Editar capa',
  'Update Layers': 'Actualizar capas',
  'Draw Shape': 'Dibujar forma',
  'Vector Stroke': 'Trazo vectorial',
  'Pen Path': 'Trazado de pluma',
  'Initial State': 'Estado inicial',
  'Open Document': 'Abrir documento',
  'Remote Mask': 'Máscara remota',

  // Command names and brush descriptions
  'Clear Selection / Layer': 'Borrar selección o capa',
  'Clear active selection or clear active layer content':
    'Borra el contenido de la selección o de la capa activa',
  'Custom brush': 'Pincel personalizado',
  'Clip Studio Paint Textured Brush': 'Pincel con textura de Clip Studio Paint',
  'Clip Studio Paint Brush': 'Pincel de Clip Studio Paint',
  'Symmetry: {mode}': 'Simetría: {mode}',
  'symmetryShort::V': 'V',
  'symmetryShort::H': 'H',
  'symmetryShort::4×': '4×',
  'symmetryShort::Rad': 'Rad',
  'symmetryShort::Kal': 'Cal',

  // Clip Studio Paint brush import notices
  'Unsupported CSP non-brush sub-tool detected ({category}): imported with fallback brush parameters.':
    'Subherramienta de CSP que no es un pincel ({category}): se importó con parámetros de pincel alternativos.',
  'Missing external paper texture material ({materials}): not embedded in MaterialFile; paper grain disabled.':
    'Falta la textura de papel ({materials}): no está incluida en el archivo; se desactivó el grano del papel.',
  'Missing external brush tip material ({materials}): not embedded in MaterialFile; using procedural tip fallback.':
    'Falta el material de la punta ({materials}): no está incluido en el archivo; se usa una punta generada.',
  'Missing external dual brush tip material ({materials}): not embedded in MaterialFile; using procedural fallback.':
    'Falta el material de la punta del pincel dual ({materials}): no está incluido en el archivo; se usa una forma generada.',

  // Storage
  'Storage quota exceeded: could not save {item}. Free up browser storage space.':
    'Almacenamiento lleno: no se pudo guardar {item}. Libera espacio de almacenamiento.',
  'Browser storage quota exceeded. Some local data could not be saved.':
    'Almacenamiento lleno. Algunos datos locales no se pudieron guardar.',
  'active decoration preset': 'el ajuste de decoración activo',
  'artist name flag': 'el nombre de artista',
  'custom sub tool groups': 'los grupos de subherramientas personalizados',
  'palm rejection mode': 'el modo de rechazo de palma',
  'saved looks': 'los aspectos guardados',
  'sphere floating position': 'la posición de la esfera de color',
  'text settings': 'los ajustes de texto',
  'user brush tips': 'las puntas de pincel del usuario',

  // File dialog filters
  'Photoshop Document': 'Documento de Photoshop',
  'Brushes & Color Sets': 'Pinceles y juegos de colores',
  'Images': 'Imágenes',

  // Default names
  'Workspace {n}': 'Espacio de trabajo {n}',
  'Auto Action {n}': 'Acción automática {n}',
  'Default Actions': 'Acciones predeterminadas',
  'Scene {n}': 'Escena {n}',
  'Lighting Setup {n}': 'Iluminación {n}',

  // 3D light names
  'Light {n}': 'Luz {n}',
  'Spot {n}': 'Foco {n}',
  'Point {n}': 'Punto {n}',
  'studio3dLight::Key': 'Principal',
  'studio3dLight::Fill': 'Relleno',
  'studio3dLight::Rim': 'Contorno',
  'studio3dLight::Spot': 'Foco',
  'studio3dLight::Cool Fill': 'Relleno frío',
  'studio3dLight::Warm Rim': 'Contorno cálido',
  'studio3dLight::Warm Key': 'Principal cálida',
  'studio3dLight::Cool Sky': 'Cielo frío',
  'studio3dLight::Ice Rim': 'Contorno helado',
  'studio3dLight::Magenta Key': 'Principal magenta',
  'studio3dLight::Cyan Rim': 'Contorno cian',
  'studio3dLight::Violet Fill': 'Relleno violeta',
  'studio3dLight::Golden Sun': 'Sol dorado',
  'studio3dLight::Dusk Sky': 'Cielo crepuscular',
  'studio3dLight::Ember Rim': 'Contorno de brasas',
  'studio3dLight::Crimson Key': 'Principal carmesí',
  'studio3dLight::Scarlet Rim': 'Contorno escarlata',
  'studio3dLight::Soft Key': 'Principal suave',
  'studio3dLight::Wrap Fill': 'Relleno envolvente',
  'studio3dLight::Halo Rim': 'Contorno de halo',

  // Collaboration: permission and connection messages
  'Layer is locked by {name}': '{name} bloqueó esta capa',
  'Only {name} or the Host can unlock this layer': 'Solo {name} o el anfitrión pueden desbloquear esta capa',
  'Only {name} or the Host can lock this layer': 'Solo {name} o el anfitrión pueden bloquear esta capa',
  'Cannot delete "{layer}" — locked by {name}': 'No se puede eliminar "{layer}": bloqueada por {name}',
  'Cannot delete "{layer}" — owned by {name}': 'No se puede eliminar "{layer}": pertenece a {name}',
  'Only the lock owner or the Host can unlock this layer':
    'Solo quien la bloqueó o el anfitrión pueden desbloquear esta capa',
  'Only the layer owner or the Host can lock this layer':
    'Solo el propietario o el anfitrión pueden bloquear esta capa',
  'Cannot delete "{layer}" — locked by another user':
    'No se puede eliminar "{layer}": bloqueada por otro usuario',
  'Cannot delete "{layer}" — owned by another user':
    'No se puede eliminar "{layer}": pertenece a otro usuario',
  'Cannot lock layer under another peer ID': 'No se puede bloquear una capa en nombre de otro usuario',
  'Cannot reassign layer ownership': 'No se puede cambiar el propietario de la capa',
  "Cannot modify ownership of another user's layer": 'No se puede cambiar el propietario de una capa ajena',
  'Only the layer owner or Host can lock this layer':
    'Solo el propietario o el anfitrión pueden bloquear esta capa',
  'Only the layer owner or Host can delete this layer':
    'Solo el propietario o el anfitrión pueden eliminar esta capa',
  'Cannot delete a layer locked by another user': 'No se puede eliminar una capa bloqueada por otro usuario',
  'Cannot delete a locked layer': 'No se puede eliminar una capa bloqueada',
  "Cannot delete another user's layer": 'No se puede eliminar una capa ajena',
  'Cannot delete another user layer': 'No se puede eliminar una capa ajena',
  "Cannot unlock another user's layer": 'No se puede desbloquear una capa ajena',
  'Cannot unlock another user layer': 'No se puede desbloquear una capa ajena',
  'Only the Host can moderate participants': 'Solo el anfitrión puede moderar a los participantes',
  'You were kicked by the host': 'El anfitrión te expulsó',
  'You have been banned from this room': 'Tienes prohibido el acceso a esta sala',
  'Must join room before sending chat messages': 'Únete a la sala antes de enviar mensajes',
  'Must join room before sending actions': 'Únete a la sala antes de enviar acciones',
  'Must join room before drawing': 'Únete a la sala antes de dibujar',
  'Action not permitted': 'Acción no permitida',
  'Too many connection attempts': 'Demasiados intentos de conexión',
  'Room is full': 'La sala está llena',
  'Room is full (maximum {count} guests)': 'La sala está llena (máximo {count} invitados)',
  'Host closed the room': 'El anfitrión cerró la sala',
  'Host closed the P2P room': 'El anfitrión cerró la sala P2P',
  'Host disconnected from the P2P room': 'El anfitrión se desconectó de la sala P2P',
  'Host closed the connection before handshake completed':
    'El anfitrión cerró la conexión antes de completarla',
  'Connection timed out ({url})': 'Se agotó el tiempo de conexión ({url})',
  'Failed to connect to socket server ({url})': 'No se pudo conectar con el servidor ({url})',
  'Failed to bind to port {port}: {reason}': 'No se puede usar el puerto {port}: {reason}',
  'Worldwide tunnel failed: {reason}': 'No se pudo iniciar el túnel global: {reason}',
  'Could not reach the room host. Verify the Room Code/Secret and ensure the host tablet is online.':
    'No se pudo contactar con el anfitrión. Verifica el código y el secreto de la sala y que el anfitrión esté en línea.',
  'The room host could not prove that it knows the Room Secret.':
    'El anfitrión no pudo demostrar que conoce el secreto de la sala.',

  // Color set import errors
  'Clip Studio color set file is empty.': 'El juego de colores de Clip Studio está vacío.',
  'Clip Studio color set file exceeds 8 MB limit.':
    'El juego de colores de Clip Studio supera el límite de 8 MB.',
  'Invalid Clip Studio color set (.cls): missing SLCC header.':
    'Juego de colores de Clip Studio (.cls) no válido: falta la cabecera SLCC.',
  'Clip Studio color set (.cls) is truncated.': 'El juego de colores (.cls) está incompleto.',
  'Clip Studio color set (.cls) header is truncated.':
    'La cabecera del juego de colores (.cls) está incompleta.',
  'Clip Studio color set contains no color swatches.': 'El juego de colores no contiene muestras.',
  'Clip Studio color set (.cls) color table is truncated.':
    'La tabla de colores del archivo .cls está incompleta.',
  'Clip Studio color set (.cls) has an invalid swatch entry.':
    'El archivo .cls contiene una muestra no válida.',
  'No opaque colors found in Clip Studio color set.': 'No hay colores opacos en el juego de colores.',
  'Invalid PNG file: missing PNG signature.': 'PNG no válido: falta la firma PNG.',
  'PNG file is truncated.': 'El archivo PNG está incompleto.',
  'Invalid PNG IHDR chunk.': 'Cabecera IHDR de PNG no válida.',
  'PNG image has zero dimensions.': 'La imagen PNG no tiene dimensiones.',
  'PNG image dimensions exceed safety limit.': 'Las dimensiones del PNG superan el límite.',
  'Unsupported PNG encoding parameters.': 'Codificación PNG no compatible.',
  'Unsupported PNG filter type: {value}': 'Tipo de filtro PNG no compatible: {value}',
  'Unsupported PNG color type: {value}': 'Tipo de color PNG no compatible: {value}',
  'Unsupported PNG bit depth: {value}': 'Profundidad de bits PNG no compatible: {value}',
  'Invalid PNG file: missing IHDR chunk.': 'PNG no válido: falta el bloque IHDR.',
  'Invalid PNG file: missing IDAT image data.': 'PNG no válido: faltan los datos de imagen.',
  'Indexed PNG is missing PLTE palette chunk.': 'Al PNG indexado le falta la paleta.',
  'Failed to decompress PNG image data.': 'No se pudieron descomprimir los datos del PNG.',
  'PNG scanline data is truncated.': 'Los datos del PNG están incompletos.',
  'Interlaced PNG scanline data is truncated.': 'Los datos del PNG entrelazado están incompletos.',
  'PNG palette file is empty.': 'El archivo de paleta PNG está vacío.',
  'PNG palette file exceeds 25 MB limit.': 'El archivo de paleta PNG supera el límite de 25 MB.',
  'Invalid PNG palette file: missing PNG signature.': 'Paleta PNG no válida: falta la firma PNG.',
  'No opaque colors found in PNG palette image.': 'No hay colores opacos en la paleta PNG.',
  'Unsupported color set format "{format}".': 'Formato de juego de colores no compatible "{format}".',
  'Maximum of {count} color sets reached. Delete a set before importing.':
    'Se alcanzó el máximo de {count} juegos de colores. Elimina uno antes de importar.',
};
