// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsAppearanceSection } from "@/components/settings/SettingsAppearanceSection";
import { resolveSection } from "@/components/settings/SettingsConfig";

afterEach(() => {
  cleanup();
});

describe("Settings appearance section", () => {
  it("is a first-class settings section", () => {
    expect(resolveSection("appearance")).toBe("appearance");
  });

  it("exposes the three theme choices with the active one pressed", () => {
    const setPreference = vi.fn();
    render(
      <SettingsAppearanceSection
        preference="dark"
        setPreference={setPreference}
      />,
    );

    const paper = screen.getByRole("button", { name: "Paper" });
    const lamp = screen.getByRole("button", { name: "Lamp" });
    const system = screen.getByRole("button", { name: "System" });
    expect(paper.getAttribute("aria-pressed")).toBe("false");
    expect(lamp.getAttribute("aria-pressed")).toBe("true");
    expect(system.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(paper);
    expect(setPreference).toHaveBeenCalledWith("light");
    fireEvent.click(system);
    expect(setPreference).toHaveBeenCalledWith("system");
  });
});
