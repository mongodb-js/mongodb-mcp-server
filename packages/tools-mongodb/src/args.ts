import { z } from "zod";
import { EJSON } from "bson";
import { ANY_ADDITIONAL_PROPERTIES } from "@mongodb-js/mcp-core";

function deserializeEJSON<T extends object | undefined>(value: T): T {
    if (!value) {
        return value;
    }

    return EJSON.deserialize(value, { relaxed: false }) as T;
}

export function zEJSON(): z.ZodRecord<z.ZodString, z.ZodUnknown> {
    return z.object({}).loose().meta(ANY_ADDITIONAL_PROPERTIES).transform(deserializeEJSON) as unknown as z.ZodRecord<
        z.ZodString,
        z.ZodUnknown
    >;
}

/**
 * A discriminated union wrapped in an array that must hold exactly one element.
 *
 * Cursor cannot construct a tool call payload when the input schema contains a
 * bare discriminated union, so tools that accept one of several shapes wrap the
 * union in a single-element array instead.
 */
export function zSingleDiscriminatedUnion<
    const Types extends readonly [z.core.$ZodTypeDiscriminable, ...z.core.$ZodTypeDiscriminable[]],
    Disc extends string,
>(discriminator: Disc, options: Types): z.ZodArray<z.ZodDiscriminatedUnion<Types, Disc>> {
    return z.array(z.discriminatedUnion(discriminator, options)).min(1).max(1);
}
