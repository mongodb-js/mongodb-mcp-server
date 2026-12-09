import { MongoServerError } from "mongodb";

const UNAUTHORIZED_ERROR_CODE = 13;

export function isUnauthorizedError(error: unknown): boolean {
    return (
        error instanceof MongoServerError &&
        (error.code === UNAUTHORIZED_ERROR_CODE || error.codeName === "Unauthorized")
    );
}
