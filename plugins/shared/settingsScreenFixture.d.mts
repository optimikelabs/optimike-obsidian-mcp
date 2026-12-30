export function renderSettingsScreen(options: {
  build: (options: any) => Promise<any>;
  entryPoint: string;
  getLanguage?: () => string;
  storedLanguage?: string | null;
  stored?: unknown;
}): Promise<{
  headings: string[];
  settings: Array<{
    name: string;
    description: string;
    value: boolean;
    change: (value: boolean) => Promise<void>;
  }>;
  saved: any[];
}>;
