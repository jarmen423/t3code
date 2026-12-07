import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { SecretReference } from "./secretReference.ts";

const PROVIDER_SLUG_MAX_CHARS = 64;
const PROVIDER_SLUG_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const ENVIRONMENT_VARIABLE_NAME_MAX_CHARS = 128;
const ENVIRONMENT_VARIABLE_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const slugSchema = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_SLUG_MAX_CHARS),
  Schema.isPattern(PROVIDER_SLUG_PATTERN),
);

export const ProviderDriverKind = slugSchema.pipe(Schema.brand("ProviderDriverKind"));
export type ProviderDriverKind = typeof ProviderDriverKind.Type;

export const isProviderDriverKind = Schema.is(ProviderDriverKind);

export const ProviderInstanceId = slugSchema.pipe(Schema.brand("ProviderInstanceId"));
export type ProviderInstanceId = typeof ProviderInstanceId.Type;

export const ProviderInstanceEnvironmentVariableName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(ENVIRONMENT_VARIABLE_NAME_MAX_CHARS),
  Schema.isPattern(ENVIRONMENT_VARIABLE_NAME_PATTERN),
);
export type ProviderInstanceEnvironmentVariableName =
  typeof ProviderInstanceEnvironmentVariableName.Type;

const ProviderInstanceEnvironmentVariableValue = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.Union([Schema.String, SecretReference]),
  sensitive: Schema.Boolean,
  valueRedacted: Schema.optionalKey(Schema.Boolean),
});

// A reference is encoded beside an empty value so older servers and clients still decode it.
const StoredProviderInstanceEnvironmentVariable = Schema.Struct({
  name: ProviderInstanceEnvironmentVariableName,
  value: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sensitive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  valueRedacted: Schema.optionalKey(Schema.Boolean),
  secret: Schema.optionalKey(SecretReference),
});

export const ProviderInstanceEnvironmentVariable = StoredProviderInstanceEnvironmentVariable.pipe(
  Schema.decodeTo(
    Schema.toType(ProviderInstanceEnvironmentVariableValue),
    SchemaTransformation.transform<
      typeof ProviderInstanceEnvironmentVariableValue.Type,
      typeof StoredProviderInstanceEnvironmentVariable.Type
    >({
      decode: ({ secret, ...variable }) =>
        secret === undefined ? variable : { ...variable, value: secret, sensitive: true },
      encode: ({ value, ...variable }) =>
        typeof value === "string"
          ? { ...variable, value }
          : { ...variable, value: "", secret: value },
    }),
  ),
);
export type ProviderInstanceEnvironmentVariable = typeof ProviderInstanceEnvironmentVariable.Type;

export const ProviderInstanceEnvironment = Schema.Array(ProviderInstanceEnvironmentVariable);
export type ProviderInstanceEnvironment = typeof ProviderInstanceEnvironment.Type;

/** Character cap for a stored icon URI, including the data-URI prefix. */
const PROVIDER_INSTANCE_ICON_MAX_CHARS = 48_000;
/** Decoded byte cap for a base64 PNG or SVG icon. */
export const PROVIDER_INSTANCE_ICON_MAX_DECODED_BYTES = 32 * 1024;

const PROVIDER_INSTANCE_DATA_ICON_PATTERN =
  /^data:image\/(?:png|svg\+xml);base64,((?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?)$/;
/** Accept a user-configured instance icon: a base64 PNG/SVG data URI or a
 * credential-free https URL, else null. Render the result as an image,
 * never as HTML or inline SVG. */
export function resolveProviderInstanceIcon(icon: string | null | undefined): string | null {
  if (icon === null || icon === undefined) return null;
  const value = icon.trim();
  if (value.length === 0 || value.length > PROVIDER_INSTANCE_ICON_MAX_CHARS) return null;
  const dataIcon = PROVIDER_INSTANCE_DATA_ICON_PATTERN.exec(value);
  if (dataIcon) {
    const payload = dataIcon[1] ?? "";
    if (payload.length === 0) return null;
    const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
    const decodedBytes = (payload.length / 4) * 3 - padding;
    if (decodedBytes <= 0 || decodedBytes > PROVIDER_INSTANCE_ICON_MAX_DECODED_BYTES) return null;
    return value;
  }
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hostname === "" ||
      url.href.length > PROVIDER_INSTANCE_ICON_MAX_CHARS
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}
const isProviderInstanceIcon = Schema.makeFilter(
  (value: string) =>
    resolveProviderInstanceIcon(value) !== null ||
    "an https URL or a base64 PNG or SVG data URI within the size cap",
);
/**
 * Canonical instance icon. Decoding trims, rejects other schemes, and
 * normalizes https URLs. An absent key stays absent so older settings files
 * keep decoding.
 */
export const ProviderInstanceIcon = TrimmedNonEmptyString.check(
  Schema.isMaxLength(PROVIDER_INSTANCE_ICON_MAX_CHARS),
  isProviderInstanceIcon,
).pipe(
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value) => resolveProviderInstanceIcon(value) ?? value,
      encode: (value) => resolveProviderInstanceIcon(value) ?? value,
    }),
  ),
);
export type ProviderInstanceIcon = typeof ProviderInstanceIcon.Type;
/** What drivers receive: every secret reference has been read into a plain value. */
export type ResolvedProviderInstanceEnvironment = ReadonlyArray<
  Omit<ProviderInstanceEnvironmentVariable, "value"> & { readonly value: string }
>;
=======

/** Whether T3 may read this provider's local usage files and sign-in. Unset means not asked yet. */
export const ProviderUsageAccess = Schema.Literals(["allowed", "denied"]);
export type ProviderUsageAccess = typeof ProviderUsageAccess.Type;

>>>>>>> upstream/main
/** Drivers decode their own config; unknown-driver envelopes round-trip verbatim across versions. */
export const ProviderInstanceConfig = Schema.Struct({
  driver: ProviderDriverKind,
  displayName: Schema.optional(TrimmedNonEmptyString),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  // Optional image for this instance only. Registry CDN icons stay on
  // `ServerProvider.iconUrl` and are not read from here.
  icon: Schema.optional(ProviderInstanceIcon),
  environment: Schema.optionalKey(ProviderInstanceEnvironment),
  enabled: Schema.optionalKey(Schema.Boolean),
  usageAccess: Schema.optionalKey(ProviderUsageAccess),
  config: Schema.optionalKey(Schema.Unknown),
});
export type ProviderInstanceConfig = typeof ProviderInstanceConfig.Type;

/** The user's answer recorded on an instance; a default instance with no entry gets one. */
export const withProviderUsageAccess = (
  instance: ProviderInstanceConfig | undefined,
  driver: ProviderDriverKind,
  usageAccess: ProviderUsageAccess,
): ProviderInstanceConfig => ({ ...(instance ?? { driver }), usageAccess });

export const ProviderInstanceMutation = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("upsert"),
    instanceId: ProviderInstanceId,
    instance: ProviderInstanceConfig,
  }),
  Schema.Struct({
    operation: Schema.Literal("remove"),
    instanceId: ProviderInstanceId,
  }),
]);
export type ProviderInstanceMutation = typeof ProviderInstanceMutation.Type;

export const ProviderInstanceConfigMap = Schema.Record(ProviderInstanceId, ProviderInstanceConfig);
export type ProviderInstanceConfigMap = typeof ProviderInstanceConfigMap.Type;

/** Driver-kind ids keep stored selections routable without migration. */
export const defaultInstanceIdForDriver = (driver: ProviderDriverKind): ProviderInstanceId =>
  ProviderInstanceId.make(driver);
