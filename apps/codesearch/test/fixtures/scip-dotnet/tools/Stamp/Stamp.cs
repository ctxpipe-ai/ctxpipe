namespace Tools;

public static class Stamp
{
    public static string Now() => System.DateTime.UtcNow.ToString("O");
}
