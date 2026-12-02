import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolvePluginDirectories({
    env = process.env,
    platform = process.platform,
    home = homedir(),
} = {}) {
    const configDirectory = env.CODEX_HOME || join(home, '.codex');
    const dataDirectory = platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : env.LOCALAPPDATA || join(home, 'AppData', 'Local');

    return { configDirectory, dataDirectory };
}
