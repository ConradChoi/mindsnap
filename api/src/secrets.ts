import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

export type SsmLike = { send(cmd: GetParameterCommand): Promise<{ Parameter?: { Value?: string } }> };

// SSM parameter name variable -> the plain variable loadConfig reads. Only values that are secret are listed;
// client ids, team/key ids and origins are not secret and stay plain environment variables.
export const SECRET_PARAMS = {
  MINDSNAP_DATABASE_URL_PARAM: 'MINDSNAP_DATABASE_URL',
  MINDSNAP_GOOGLE_CLIENT_SECRET_PARAM: 'MINDSNAP_GOOGLE_CLIENT_SECRET',
  MINDSNAP_APPLE_PRIVATE_KEY_PARAM: 'MINDSNAP_APPLE_PRIVATE_KEY',
  MINDSNAP_GOOGLE_NL_KEY_PARAM: 'MINDSNAP_GOOGLE_NL_KEY',
} as const;

// Returns a copy of env with each secret filled from SSM (WithDecryption, instance role) when its *_PARAM is set.
// In production a plaintext secret variable is refused outright (secrets must not sit in unit files or the environment);
// outside production plaintext is the local-development path and *_PARAM is optional. Errors are fixed messages naming
// the variable and the AWS error type only: neither the value, the parameter name nor the SDK message is surfaced.
export async function resolveSecrets(
  env: NodeJS.ProcessEnv,
  makeClient: (region: string) => SsmLike = (region) => new SSMClient({ region }),
): Promise<NodeJS.ProcessEnv> {
  const entries = Object.entries(SECRET_PARAMS);
  if (env.NODE_ENV === 'production') {
    for (const [, plain] of entries) {
      if (env[plain] !== undefined && env[plain] !== '') throw new Error(`${plain} must not be set in production; use ${plain}_PARAM (SSM parameter name) instead`);
    }
  }
  const wanted = entries.filter(([param]) => env[param]);
  if (wanted.length === 0) return { ...env };
  const client = makeClient(env.MINDSNAP_AWS_REGION || env.AWS_REGION || 'ap-northeast-2');
  const out: NodeJS.ProcessEnv = { ...env };
  await Promise.all(
    wanted.map(async ([param, plain]) => {
      let value: string | undefined;
      try {
        const r = await client.send(new GetParameterCommand({ Name: env[param]!, WithDecryption: true }));
        value = r.Parameter?.Value;
      } catch (err) {
        throw new Error(`could not read ${param} from SSM (${(err as { name?: string }).name ?? 'error'})`);
      }
      if (!value) throw new Error(`${param} points to an empty SSM parameter`);
      out[plain] = value;
    }),
  );
  return out;
}
