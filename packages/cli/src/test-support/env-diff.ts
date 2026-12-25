/**
 * Names of the variables that differ between a child env and process.env.
 * Names only, so a failing expectation never prints the inherited values.
 */
export function changedEnvKeys(env: NodeJS.ProcessEnv | undefined): string[] {
  const child = env ?? {};
  return [...new Set([...Object.keys(child), ...Object.keys(process.env)])]
    .filter((key) => child[key] !== process.env[key])
    .sort();
}
