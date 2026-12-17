// Shared constants for the four PiOMO primary agents.
// Pure ESM: no imports.

export const AGENT_IDS = ['sisyphus', 'hephaestus', 'prometheus', 'atlas'];

export const RETIRED_AGENT_IDS = Object.freeze([]);
export const SELECTABLE_AGENT_IDS = AGENT_IDS.filter(id => !RETIRED_AGENT_IDS.includes(id));

export const DISPLAY = {
  sisyphus: 'Sisyphus',
  hephaestus: 'Hephaestus',
  prometheus: 'Prometheus',
  atlas: 'Atlas',
};

export const COLORS = {
  sisyphus: '#00CED1',
  hephaestus: '#D97706',
  prometheus: '#A78BFA',
  atlas: '#10B981',
};

export const LANES = ['daily-normal', 'daily-heavy', 'geeky-normal', 'geeky-heavy'];

export const DEFAULT_LANE = {
  sisyphus: 'daily-normal',
  hephaestus: 'geeky-normal',
  prometheus: 'daily-heavy',
  atlas: 'daily-normal',
};

// Each provider/model pair is a separate fallback rung.
export const BUILTIN_CHAINS = {
  'daily-normal': [
    { providers: ['dori-google'], model: 'gemini-4-hydrogen', variant: 'medium' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.2-sol', variant: 'medium' },
    { providers: ['commandcode'], model: 'deepseek/deepseek-v4.1-flash', variant: 'max' },
    { providers: ['routeway'], model: 'deepseek/deepseek-v4.1-flash', variant: 'max' },
  ],
  'daily-heavy': [
    { providers: ['dori-google'], model: 'gemini-4-neon', variant: 'xhigh' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.3-astra', variant: 'xhigh' },
    { providers: ['commandcode'], model: 'deepseek/deepseek-v4-pro', variant: 'max' },
  ],
  'geeky-normal': [
    { providers: ['chatgpt-subscription'], model: 'gpt-6.3-astra', variant: 'high' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.2-sol', variant: 'medium' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.1-terra', variant: 'medium' },
    { providers: ['openai-opencodex'], model: 'gpt-5.6-sol', variant: 'medium' },
  ],
  'geeky-heavy': [
    { providers: ['chatgpt-subscription'], model: 'gpt-6.3-astra', variant: 'xhigh' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.2-astra', variant: 'high' },
    { providers: ['chatgpt-subscription'], model: 'gpt-6.2-sol', variant: 'high' },
  ],
};

export const THINKING = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
