package fx;

import com.google.common.base.Strings;

/** A greeting. */
public class Greeter {
  public String greet(String name) { return "hi " + Strings.nullToEmpty(name); }
}
