// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api-client", async (orig) => ({ ...(await orig<typeof import("@/lib/api-client")>()), api: { setDisplayName: vi.fn() } }));
import { ApiError, api } from "@/lib/api-client";
import { DisplayNameForm } from "./DisplayNameForm";

describe("DisplayNameForm", () => {
  beforeEach(() => vi.clearAllMocks());

  it("has a labelled field with the saved name, the fallback and a note that trip members see name and email", () => {
    render(<DisplayNameForm initialName="Ann" email="ann.b@example.com" />);
    const field = screen.getByLabelText("Your name") as HTMLInputElement;
    expect(field.value).toBe("Ann");
    expect(field.maxLength).toBe(60);
    expect(screen.getByText(/Other people on a trip you share can see your name and email address/)).toBeTruthy();
    expect(screen.getByText(/the part of your email before the @ \(ann\.b\)/)).toBeTruthy();
  });

  it("saves the name and says so", async () => {
    vi.mocked(api.setDisplayName).mockResolvedValue({ name: "Ann B" });
    render(<DisplayNameForm initialName={null} email="ann@example.com" />);
    await userEvent.type(screen.getByLabelText("Your name"), "  Ann B ");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(api.setDisplayName).toHaveBeenCalledWith("Ann B");
    expect((await screen.findByRole("status")).textContent).toBe("Name saved.");
    expect((screen.getByLabelText("Your name") as HTMLInputElement).value).toBe("Ann B");
  });

  it("saving an empty field clears the name", async () => {
    vi.mocked(api.setDisplayName).mockResolvedValue({ name: null });
    render(<DisplayNameForm initialName="Ann" email="ann@example.com" />);
    await userEvent.clear(screen.getByLabelText("Your name"));
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(api.setDisplayName).toHaveBeenCalledWith("");
    expect((await screen.findByRole("status")).textContent).toMatch(/cleared/);
  });

  it("refuses control characters before asking, and shows a server refusal as an alert tied to the field", async () => {
    render(<DisplayNameForm initialName={null} email="ann@example.com" />);
    const field = screen.getByLabelText("Your name");
    await userEvent.type(field, "A");
    (field as HTMLInputElement).value = "A\u0007";
    await userEvent.type(field, "x");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(api.setDisplayName).not.toHaveBeenCalled();
    expect((await screen.findByRole("alert")).textContent).toMatch(/control characters/);
    expect(field.getAttribute("aria-invalid")).toBe("true");

    vi.mocked(api.setDisplayName).mockRejectedValue(new ApiError(429, "Too many changes. Slow down a little."));
    await userEvent.clear(field);
    await userEvent.type(field, "Bo");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Slow down a little");
  });
});
