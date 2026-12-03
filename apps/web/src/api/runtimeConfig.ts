import { readApiConfig, type ApiConfig } from './config';

/** This build's configuration. Read once; a bad VITE_* value stops the app here with its name. */
export const apiConfig: ApiConfig = readApiConfig(import.meta.env, window.location);
