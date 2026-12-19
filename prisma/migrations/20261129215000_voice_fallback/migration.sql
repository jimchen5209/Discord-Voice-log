-- Add voice event fallback TTS settings to serverConfig.
-- Empty string columns fall back to config.json tts.systemVoice (and en_US for messageLang).
BEGIN;
ALTER TABLE "serverConfig" ADD COLUMN "fallbackEnabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "serverConfig" ADD COLUMN "fallbackMessageLang" TEXT NOT NULL DEFAULT '';
ALTER TABLE "serverConfig" ADD COLUMN "fallbackProvider" TEXT NOT NULL DEFAULT '';
ALTER TABLE "serverConfig" ADD COLUMN "fallbackVoiceLang" TEXT NOT NULL DEFAULT '';
ALTER TABLE "serverConfig" ADD COLUMN "fallbackVoiceName" TEXT NOT NULL DEFAULT '';
COMMIT;
