package fx;

// The test sources compile with the classes of the main sources on the
// classpath, below the checkout.
public class GreeterCheck {
  public String check() {
    return new Greeter().greet("check");
  }
}
