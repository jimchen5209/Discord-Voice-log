module.exports = {
    apps: [{
        name: 'VoiceLog',
        script: './dist',
        // Options reference: https://pm2.keymetrics.io/docs/usage/application-declaration/
        // args: 'one two',
        instances: 1,
        // Fork, not cluster (pm2's default once instances is set): in cluster mode every UDP bind goes through pm2, and Fluxer voice crashes on it (ERR_INTERNAL_ASSERTION in internal/cluster/child)
        exec_mode: 'fork',
        autorestart: true,
        // The bot exits with 78 when it needs you before it can run: its data check failed (run `pnpm migrate`), or config.json was just created, migrated or is newer than this build (check it, then start the bot yourself). Restarting would only repeat that
        stop_exit_codes: [78],
        watch: false,
        max_memory_restart: '512M',
        env_production: {
            NODE_ENV: 'production'
        }
    }],

    deploy: {
        production: {
            user: 'node',
            ref: 'origin/main',
            repo: 'https://github.com/jimchen5209/Discord-Voice-log.git',
            path: '/var/www/production',
            // Stops the bot before migrating (some data versions need it stopped); `|| true` for the first deploy, when there is nothing to stop. A failed migration leaves it stopped
            'post-deploy': 'pnpm install && pnpm db:generate && pnpm build:prod && (pm2 stop ecosystem.config.js --env production || true) && pnpm migrate && pm2 startOrReload ecosystem.config.js --env production'
        }
    }
};
