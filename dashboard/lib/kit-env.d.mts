export declare const KIT_ENV_PREFIX: string;
export declare const OLD_KIT_ENV_PREFIX: string;
export declare const OLD_KIT_ENV_NOTICE: boolean;

export declare function readKitEnv(
  name: string,
  env?: Record<string, string | undefined>,
  options?: { notice?: boolean; write?: (line: string) => void },
): string | undefined;

export declare function writeKitEnv(
  values: Record<string, string | undefined>,
  env?: Record<string, string | undefined>,
): () => void;
