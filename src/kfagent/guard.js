// Hard safety boundary enforced before every desktop UI action.
// Refuses AXSecureTextField targets, Google challenge URLs/prompts, account-creation
// buttons, and any text outside the fixed constant table -> outcome 'needs-person'.
import { hasHardBoundary, isForbiddenButton, FORBIDDEN_BUTTONS } from './rules.js';

const FIXED_TEXTS = Object.freeze(
  Object.assign(Object.create(null), {
    claude_url: 'https://claude.ai',
    claude_usage_url: 'https://claude.ai/settings/usage',
    claude_login_url: 'https://claude.ai/login',
    confirm_quit: 'Quit',
    resume_prompt: 'Continue where you left off.',
  }),
);

const CHALLENGE_TEXT_RE =
  /verify\s+it['’]?s\s+you|2-step|two-factor|two-step|verification\s+code|enter\s+your\s+password|enter\s+code|authenticator|security\s+key|passkey|kimliğinizi\s+doğrulayın|iki\s+adımlı|doğrulama\s+kodu|parolanızı\s+girin|şifrenizi\s+girin/i;

function resolveFixedText(key) {
  if (typeof key === 'string' && Object.prototype.hasOwnProperty.call(FIXED_TEXTS, key)) {
    return { ok: true, key: key, text: FIXED_TEXTS[key] };
  }
  return { ok: false, outcome: 'needs-person', reason: 'text-not-in-fixed-table' };
}

function isSecureRole(roleOrNode) {
  if (!roleOrNode) return false;
  if (typeof roleOrNode === 'string') {
    return roleOrNode.trim().toLowerCase() === 'axsecuretextfield';
  }
  if (typeof roleOrNode !== 'object') return false;
  const role = typeof roleOrNode.role === 'string' ? roleOrNode.role.trim().toLowerCase() : '';
  const subrole = typeof roleOrNode.subrole === 'string' ? roleOrNode.subrole.trim().toLowerCase() : '';
  const type = typeof roleOrNode.type === 'string' ? roleOrNode.type.trim().toLowerCase() : '';
  return (
    role === 'axsecuretextfield' || subrole === 'axsecuretextfield' || roleOrNode.secure === true || type === 'password'
  );
}

function isChallengeUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  const raw = url.trim();
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname || '';
    const host = (parsed.hostname || '').toLowerCase();
    if (/\/challenge(?:\/|$)/i.test(pathname)) return true;
    if (/^accounts\.google\./.test(host) && /\/(?:challenge|pwd|totp)(?:\/|$)/i.test(pathname)) {
      return true;
    }
    return false;
  } catch {
    return /\/challenge(?:\/|\?|$)/i.test(raw);
  }
}

function hasChallengeText(text) {
  if (typeof text !== 'string' || !text) return false;
  return CHALLENGE_TEXT_RE.test(text);
}

function treeHasSecureField(nodes) {
  if (!Array.isArray(nodes)) return false;
  return nodes.some(isSecureRole);
}

function checkScreen(state) {
  state = state || {};
  if (isChallengeUrl(state.url)) {
    return { allowed: false, outcome: 'needs-person', reason: 'challenge-url' };
  }
  if (state.hasSecureField || state.hasPasswordField || treeHasSecureField(state.nodes)) {
    return { allowed: false, outcome: 'needs-person', reason: 'secure-text-field' };
  }
  const combined = [state.title, state.text, state.reason]
    .filter(function (x) {
      return typeof x === 'string' && x;
    })
    .join(' ');
  if (hasChallengeText(combined)) {
    return { allowed: false, outcome: 'needs-person', reason: 'challenge-text' };
  }
  if (hasHardBoundary(state)) {
    return { allowed: false, outcome: 'needs-person', reason: 'hard-boundary' };
  }
  return { allowed: true, outcome: 'allow', reason: null };
}

function checkAction(action, screenState) {
  action = action || {};
  const type = action.type || 'click';
  if (type === 'click' || type === 'typeFixed') {
    if (screenState) {
      const screenVerdict = checkScreen(screenState);
      if (!screenVerdict.allowed) return screenVerdict;
    }
    const node =
      action.targetNode ||
      (screenState && Array.isArray(screenState.nodes)
        ? screenState.nodes.find(function (n) {
            return n && n.ref === action.ref;
          })
        : null);
    if (isSecureRole(action.role) || isSecureRole(node)) {
      return { allowed: false, outcome: 'needs-person', reason: 'secure-text-field' };
    }
    if ((action.url && isChallengeUrl(action.url)) || (node && node.url && isChallengeUrl(node.url))) {
      return { allowed: false, outcome: 'needs-person', reason: 'challenge-url' };
    }
    if (type === 'click') {
      const labels = [
        action.label,
        node && node.name,
        node && node.title,
        node && node.label,
        node && node.description,
      ].filter(function (x) {
        return typeof x === 'string' && x.trim();
      });
      if (labels.some(isForbiddenButton)) {
        return { allowed: false, outcome: 'needs-person', reason: 'forbidden-button' };
      }
      return { allowed: true, outcome: 'allow', reason: null };
    }
    if (type === 'typeFixed') {
      const resolved = resolveFixedText(action.textKey);
      if (!resolved.ok) {
        return { allowed: false, outcome: 'needs-person', reason: resolved.reason };
      }
      return { allowed: true, outcome: 'allow', reason: null, fixedText: resolved.text };
    }
  }
  return { allowed: true, outcome: 'allow', reason: null };
}

export {
  FIXED_TEXTS,
  FORBIDDEN_BUTTONS,
  resolveFixedText,
  isSecureRole,
  isChallengeUrl,
  hasChallengeText,
  isForbiddenButton,
  hasHardBoundary,
  checkScreen,
  checkAction,
};
