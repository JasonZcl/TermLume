using System.Windows;
using System.Windows.Interop;
using Windows.Security.Credentials.UI;
using Localization = TermLume.Shared.Services.Localization;

namespace TermLume.Windows.Platform;

internal static class WindowsHello
{
    internal static async Task<bool> AvailableAsync()
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return false;
        try { return await UserConsentVerifier.CheckAvailabilityAsync() == UserConsentVerifierAvailability.Available; }
        catch (Exception) { return false; }
    }

    internal static async Task<bool> VerifyAsync(Window owner)
    {
        if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return false;
        var result = await UserConsentVerifierInterop.RequestVerificationForWindowAsync(
            new WindowInteropHelper(owner).Handle, Localization.Text("验证身份以继续使用 TermLume"));
        return result == UserConsentVerificationResult.Verified;
    }
}
