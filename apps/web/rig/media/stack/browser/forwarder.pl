# perl forwarder.pl <port on 127.0.0.1> <address> <port>
# Makes the driver reachable as http://localhost, which a browser counts as a secure context.
use strict; use warnings;
use IO::Socket::INET;
use IO::Select;
use Socket qw(IPPROTO_TCP TCP_NODELAY);

$SIG{CHLD} = 'IGNORE';
my ($port, $address, $to) = @ARGV;
my $server = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $port, Listen => 16, Proto => 'tcp', Reuse => 1) or die $!;
while (my $near = $server->accept()) {
  my $child = fork();
  die $! unless defined $child;
  if ($child) { close $near; next; }
  my $far = IO::Socket::INET->new(PeerAddr => $address, PeerPort => $to, Proto => 'tcp') or exit 1;
  setsockopt($_, IPPROTO_TCP, TCP_NODELAY, 1) for ($near, $far);
  my $both = IO::Select->new($near, $far);
  while (my @ready = $both->can_read()) {
    for my $from (@ready) {
      my $size = sysread($from, my $data, 65536);
      exit 0 unless $size;
      my $into = $from == $near ? $far : $near;
      for (my $sent = 0; $sent < $size;) {
        my $some = syswrite($into, $data, $size - $sent, $sent);
        exit 0 unless $some;
        $sent += $some;
      }
    }
  }
}
