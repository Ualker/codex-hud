import { startObserver } from './settings.js';

// Imported before all collectors and theme modules, which read the effective
// environment at module initialization.
export const observer = process.argv[2] === '--observe' ? startObserver() : undefined;
