require "rack"

# A greeting.
class Greeter
  def greet(name) = "hi #{name} #{Rack::VERSION}"
end
