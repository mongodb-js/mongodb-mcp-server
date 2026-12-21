import { describe, it, expect } from "vitest";
import {
    createPasswordForm,
    submitPasswordForm,
    waitForPasswordForm,
    renderPasswordForm,
    passwordFormResultPage,
} from "./urlPasswordForm.js";

describe("URL password form", () => {
    it("delivers a submitted password to the waiting tool", async () => {
        const form = createPasswordForm();

        expect(submitPasswordForm(form.token, "submitted-password")).toBe(true);
        await expect(waitForPasswordForm(form.token)).resolves.toBe("submitted-password");
    });

    it("rejects a second submission", () => {
        const form = createPasswordForm();
        submitPasswordForm(form.token, "first");

        expect(submitPasswordForm(form.token, "second")).toBe(false);
    });

    it("renders a page with the token in the form action", () => {
        const form = createPasswordForm();

        const html = renderPasswordForm(form.token);
        expect(html).toContain(`token=${form.token}`);
        expect(html).toContain('type="password"');
        expect(passwordFormResultPage(true)).toContain("Password submitted");
        submitPasswordForm(form.token, "cleanup");
    });
});
