"""Shared helpers for browser-driven E2E scripts."""


def macos_keychain_args():
    """Chromium keychain suppression args needed on macOS only.

    Returns ('--use-mock-keychain', '--password-store=basic') on darwin so
    headless launches do not touch the real login keychain; empty tuple on
    other platforms.
    """
    import sys

    if sys.platform == "darwin":
        return ("--use-mock-keychain", "--password-store=basic")
    return ()
