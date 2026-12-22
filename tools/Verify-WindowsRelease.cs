#:property PublishAot=false
using System.Reflection;

// Exercise the actual updater from the signed payload, not a duplicate trust policy in CI.
var assembly = Assembly.LoadFrom(Path.Combine(args[0], "TermLume.Shared.dll"));
var metadata = assembly.GetCustomAttributes<AssemblyMetadataAttribute>().ToDictionary(item => item.Key, item => item.Value);
if (metadata.GetValueOrDefault("TermLumeReleaseTag") != args[1] ||
    metadata.GetValueOrDefault("TermLumeUpdateSignerSha256") != args[2])
    throw new InvalidDataException("Packaged tag or signing certificate differs from the release configuration.");

var trust = assembly.GetType("TermLume.Shared.Services.UpdatePackageTrust", throwOnError: true)!;
if (trust.GetMethod("Verify", [typeof(string)])!.Invoke(null, [args[3]]) is not true)
    throw new InvalidDataException("Update verification failed.");
