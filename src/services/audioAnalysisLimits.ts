// Shared by browser, MCP, production preview and the outbound audio gateway.
export const ANALYSIS_MAX_MINUTES = 20;
export const ANALYSIS_MAX_SECONDS = ANALYSIS_MAX_MINUTES * 60;
export const ANALYSIS_SAMPLE_RATE = 16_000;
export const ANALYSIS_BYTES_PER_SECOND = ANALYSIS_SAMPLE_RATE * 2; // mono PCM16
export const ANALYSIS_MAX_PCM_BYTES = ANALYSIS_MAX_SECONDS * ANALYSIS_BYTES_PER_SECOND;
// Allow for WAV headers and FFmpeg metadata without relaxing the duration check.
export const ANALYSIS_MAX_WAV_BYTES = ANALYSIS_MAX_PCM_BYTES + 64 * 1024;
export const ANALYSIS_TIMEOUT_MS = 4 * 60_000;
