import { Schema } from 'effect';

export const SERVICE_INSTANCE_QUERY =
  'query($e:String!,$s:String!){serviceInstance(environmentId:$e,serviceId:$s){id latestDeployment{id}}}';

export const ServiceInstanceData = Schema.Struct({
  serviceInstance: Schema.Struct({
    id: Schema.String,
    latestDeployment: Schema.NullOr(Schema.Struct({ id: Schema.String })),
  }),
});

/** Rendered, so `${{...}}` references are resolved into the generated credentials. */
export const VARIABLES_QUERY =
  'query($p:String!,$e:String!,$s:String!){variables(projectId:$p,environmentId:$e,serviceId:$s)}';

/** Decoding drops every undeclared variable, so no other credential is held. */
export const ReadOnlyUrlData = Schema.Struct({
  variables: Schema.Struct({
    READONLY_DATABASE_URL: Schema.optional(Schema.NullOr(Schema.String)),
    RAILWAY_PRIVATE_DOMAIN: Schema.optional(Schema.NullOr(Schema.String)),
  }),
});
