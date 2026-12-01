namespace Fixture;

public sealed class Greeter(string name)
{
    public string Greet() => $"Hello, {name}";
}

public static class Program
{
    public static string Welcome() => new Greeter(Names.Default).Greet();
}
