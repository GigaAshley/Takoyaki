/**
 * First-account setup asks for the person's name: it's required, and it goes
 * to the server with the account so the new account starts named.
 */
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";

vi.mock("./initial-avatar", () => ({ makeInitialAvatar: vi.fn().mockResolvedValue(new Blob(["x"])) }));

// Mock all the @/main-axios imports Auth.tsx uses so it can mount cleanly.
vi.mock("@/main-axios", () => ({
  loginUser: vi.fn().mockResolvedValue({ success: true }),
  registerUser: vi.fn().mockResolvedValue({}),
  getUserInfo: vi.fn().mockResolvedValue({ username: "user", userId: "u1", is_admin: false }),
  getPasswordLoginAllowed: vi.fn().mockResolvedValue({ allowed: true }),
  getOIDCConfig: vi.fn().mockResolvedValue(null),
  getSetupRequired: vi.fn().mockResolvedValue({ setup_required: true }),
  getOIDCAuthorizeUrl: vi.fn(),
  verifyTOTPLogin: vi.fn(),
  getCurrentToken: vi.fn().mockResolvedValue(null),
  appReadyPromise: Promise.resolve(),
}));

vi.mock("@/branding/branding-store", () => ({
  useBrandingConfig: vi.fn().mockReturnValue({ logoPath: null, wordmarkPath: null, wordmarkText: null, faviconPath: null }),
}));

vi.mock("@/i18n/i18n", () => ({ default: { language: "en" } }));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("@/components/button", () => ({
  Button: ({ children, ...props }: React.PropsWithChildren<React.ButtonHTMLAttributes<HTMLButtonElement>>) =>
    <button {...props}>{children}</button>,
}));

vi.mock("@/components/input", () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));

vi.mock("@/components/separator", () => ({
  Separator: () => <hr />,
}));

vi.mock("@/components/checkbox", () => ({
  Checkbox: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input type="checkbox" {...props} />,
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("lucide-react", () => ({
  Eye: () => null,
  EyeOff: () => null,
  User: () => null,
  KeyRound: () => null,
  ArrowLeft: () => null,
  Shield: () => null,
  CheckCircle2: () => null,
}));

vi.mock("./silent-signin", () => ({
  removeSilentSigninFromSearch: vi.fn(),
  shouldTriggerSilentSignin: vi.fn().mockReturnValue(false),
}));


import { registerUser } from "@/main-axios";
import { toast } from "sonner";
import { Auth } from "./Auth";

describe("first-account setup", () => {
  it("won't create the account without a name, and sends the name with it", async () => {
    render(<Auth onLogin={vi.fn()} />);
    const name = (await screen.findByPlaceholderText("auth.yourNamePlaceholder")) as HTMLInputElement;
    fireEvent.change(screen.getByPlaceholderText("choose_a_username"), { target: { value: "robin" } });
    const pw = document.querySelectorAll('input[type="password"]');
    fireEvent.change(pw[0], { target: { value: "s3cret123" } });
    fireEvent.change(pw[1], { target: { value: "s3cret123" } });
    const form = name.closest("form")!;

    fireEvent.submit(form);
    expect(toast.error).toHaveBeenCalledWith("errors.requiredField");
    expect(registerUser).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: " Robin Hart " } });
    fireEvent.submit(form);
    await waitFor(() => expect(registerUser).toHaveBeenCalled());
    const args = (registerUser as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(args[0]).toBe("robin");
    expect(args[3]).toBe("Robin Hart");
  });
});
