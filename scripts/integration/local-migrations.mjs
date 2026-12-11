import { spawnSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const [mode, ...names] = process.argv.slice(2);
if (!['--check', '--apply'].includes(mode) || names.length === 0 ||
    names.some(name => !/^\d{14}_[a-z0-9_]+\.sql$/.test(name))) {
    throw new Error('Usage: node scripts/integration/local-migrations.mjs (--check | --apply) <migration.sql> [...]');
}

const directory = realpathSync(fileURLToPath(new URL('../../supabase/migrations/', import.meta.url)));
const files = names.map(name => {
    const file = realpathSync(join(directory, name));
    if (dirname(file) !== directory) throw new Error('Migration must be in this worktree');
    return { name, sql: readFileSync(file, 'utf8') };
});

const context = spawnSync('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], { encoding: 'utf8' });
const dockerHost = process.env.DOCKER_HOST || context.stdout?.trim();
if (context.status !== 0 || !/^(npipe:\/\/\/\/\.\/pipe\/|unix:\/\/\/)/.test(dockerHost ?? '')) {
    throw new Error('Use a local Docker daemon for fixture replay');
}

const container = 'supabase_db_notebook-exp-20261127';
const result = spawnSync('docker', ['inspect', '--format', '{{.State.Running}}', container], { encoding: 'utf8' });
if (result.status !== 0 || result.stdout.trim() !== 'true') {
    throw new Error('Start the dedicated local notebook-exp-20261127 database before replaying migrations');
}

for (const { name, sql } of files) {
    if (mode === '--check') {
        console.log(`Ready to replay ${name} on ${container}`);
        continue;
    }
    const apply = spawnSync('docker', [
        'exec', '-i', container, 'psql', '-X', '-U', 'postgres', '-d', 'postgres',
        '--set=ON_ERROR_STOP=1', '--single-transaction', '--quiet', '--file=-',
    ], { input: sql, encoding: 'utf8' });
    if (apply.status !== 0) {
        if (apply.stderr) process.stderr.write(apply.stderr);
        throw new Error(`Local replay failed for ${name}`);
    }
    console.log(`Replayed ${name} on ${container}`);
}
