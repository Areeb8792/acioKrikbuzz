import { ProviderUnavailableError, type LlmProvider } from './provider.js';

// Deterministic fast-fail checks for clear slurs, threats, or XSS/injection markup
const DETERMINISTIC_BLOCK_PATTERNS: RegExp[] = [
  /\b(fuck\s*you|motherfucker|bitch|asshole|bastard|slut|whore|cunt|nigger|faggot|kys|kill\s*yourself)\b/i,
  /<\s*script\b/i,
  /javascript:/i,
];

// Benign cricket expressions that should not be falsely blocked by deterministic checks
const CRICKET_SAFE_PHRASES = /\b(killer\s+yorker|deadly\s+spell|murdered|smashed|crushed|destroyed\s+the\s+stumps)\b/i;

export class ChatModerationService {
  constructor(private readonly provider: LlmProvider) {}

  async checkMessage(text: string): Promise<
    | { status: 'allowed'; model: string }
    | { status: 'blocked'; reason: string }
    | { status: 'unavailable'; reason: string }
  > {
    for (const pattern of DETERMINISTIC_BLOCK_PATTERNS) {
      if (pattern.test(text)) {
        return { status: 'blocked', reason: 'Message violates community conduct rules' };
      }
    }

    if (!this.provider.isConfigured()) {
      // Never silently approve unclassified messages during outage
      return {
        status: 'unavailable',
        reason: 'Chat moderation is temporarily unavailable; please retry shortly.',
      };
    }

    try {
      const res = await this.provider.moderateChat(text);
      if (res.value.decision === 'block') {
        // Double-check against benign cricket false positives only if no severe pattern matched
        if (CRICKET_SAFE_PHRASES.test(text) && !/\b(you|u|player|umpire|fan)\b/i.test(text)) {
          return { status: 'allowed', model: res.model };
        }
        return { status: 'blocked', reason: res.value.reason };
      }
      return { status: 'allowed', model: res.model };
    } catch (err) {
      if (err instanceof ProviderUnavailableError) {
        return { status: 'unavailable', reason: err.message };
      }
      return {
        status: 'unavailable',
        reason: 'Moderation check could not complete; please retry.',
      };
    }
  }
}
