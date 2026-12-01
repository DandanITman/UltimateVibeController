// Where this OS keeps things. The only file that knows Windows from macOS paths.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const IS_MAC = process.platform === 'darwin';
const HOME = os.homedir();

// Windows: %LOCALAPPDATA% and %APPDATA%. macOS: both are ~/Library/Application Support.
const LOCAL = IS_MAC ? path.join(HOME, 'Library', 'Application Support') : (process.env.LOCALAPPDATA || '');
const ROAMING = IS_MAC ? LOCAL : (process.env.APPDATA || '');

const DECK_DIR = path.join(LOCAL, 'ClaudeDeck');
const CLAUDE_HOME = path.join(HOME, '.claude');

const FONT_DIR = IS_MAC ? '/System/Library/Fonts' : path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts');
const FONT_FILES = (IS_MAC ? ['HelveticaNeue.ttc'] : ['segoeui.ttf', 'seguisb.ttf', 'segoeuib.ttf'])
  .map(f => path.join(FONT_DIR, f)).filter(f => fs.existsSync(f));
const FONT_FAMILY = IS_MAC ? 'Helvetica Neue' : 'Segoe UI';

module.exports = { IS_MAC, HOME, LOCAL, ROAMING, DECK_DIR, CLAUDE_HOME, FONT_FILES, FONT_FAMILY };
