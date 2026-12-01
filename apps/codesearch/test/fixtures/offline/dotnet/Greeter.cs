namespace Fx;

/// <summary>A greeting.</summary>
public class Greeter
{
    public string Greet(string name) => Newtonsoft.Json.JsonConvert.SerializeObject("hi " + name);
}
