import 'dart:io' show SocketException;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:supabase_flutter/supabase_flutter.dart'
    show AuthException, AuthRetryableFetchException;

import '../state/providers.dart';
import '../theme/theme.dart';
import '../widgets/glass.dart';

/// Sign in to NOVA — a port of routes/auth.tsx, down to the two colour blooms
/// behind the card.
class AuthScreen extends ConsumerStatefulWidget {
  const AuthScreen({super.key});

  @override
  ConsumerState<AuthScreen> createState() => _AuthScreenState();
}

class _AuthScreenState extends ConsumerState<AuthScreen> {
  final _email = TextEditingController();
  final _password = TextEditingController();
  final _form = GlobalKey<FormState>();
  bool _busy = false;
  bool _obscure = true;

  @override
  void dispose() {
    _email.dispose();
    _password.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    if (!(_form.currentState?.validate() ?? false)) return;
    setState(() => _busy = true);
    final messenger = ScaffoldMessenger.of(context);
    try {
      await ref.read(authActionsProvider).signIn(_email.text, _password.text);
      if (!mounted) return;
      messenger.showSnackBar(const SnackBar(content: Text('Welcome back.')));
      // The router's redirect takes it from here.
    } catch (e) {
      if (!mounted) return;
      messenger.showSnackBar(SnackBar(content: Text(_readable(e))));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }


  /// Supabase's own exception text is for a log, not for someone trying to get
  /// in: a failed sign-in reads as `AuthRetryableFetchException(message:
  /// ClientException with SocketFailed host lookup …)`, which says nothing
  /// about what to do next.
  String _readable(Object e) {
    if (e is AuthRetryableFetchException) {
      return 'Could not reach NOVA — check your connection and try again.';
    }
    if (e is AuthException) {
      final m = e.message.toLowerCase();
      if (m.contains('invalid login credentials')) {
        return 'Email or password is wrong.';
      }
      if (m.contains('email not confirmed')) {
        return 'This email has not been confirmed yet.';
      }
      return e.message;
    }
    if (e is SocketException) {
      return 'Could not reach NOVA — check your connection and try again.';
    }
    return 'Sign-in failed. Try again.';
  }

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Scaffold(
      backgroundColor: c.background,
      body: Stack(
        children: [
          // The two soft blooms behind the card.
          Positioned(
            top: -140,
            left: -140,
            child: _Bloom(color: c.primary.withValues(alpha: 0.20), size: 420),
          ),
          Positioned(
            bottom: -140,
            right: -140,
            child: _Bloom(color: c.bull.withValues(alpha: 0.18), size: 420),
          ),
          SafeArea(
            child: Center(
              child: SingleChildScrollView(
                padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 32),
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 420),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      /* ---- brand ---- */
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Container(
                            height: 38,
                            width: 38,
                            decoration: BoxDecoration(
                              gradient: c.gradientPrimary,
                              borderRadius: BorderRadius.circular(R.lg),
                              boxShadow: c.glow(c.primary),
                            ),
                            child: Icon(
                              Icons.trending_up_rounded,
                              size: 21,
                              color: c.background,
                            ),
                          ),
                          const SizedBox(width: 10),
                          Column(
                            crossAxisAlignment: CrossAxisAlignment.start,
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                'NOVA',
                                style: NovaText.display(
                                  size: 18,
                                  weight: FontWeight.w600,
                                  color: c.foreground,
                                  letterSpacing: -0.4,
                                  height: 1.1,
                                ),
                              ),
                              Text(
                                'TERMINAL',
                                style: NovaText.display(
                                  size: 10,
                                  color: c.mutedFg,
                                  letterSpacing: 2.4,
                                  height: 1.2,
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                      const SizedBox(height: 32),

                      /* ---- card ---- */
                      Glass(
                        padding: const EdgeInsets.all(26),
                        child: Form(
                          key: _form,
                          child: Column(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Text(
                                'Sign in to NOVA',
                                style: NovaText.display(
                                  size: 20,
                                  weight: FontWeight.w600,
                                  color: c.foreground,
                                  letterSpacing: -0.4,
                                ),
                              ),
                              const SizedBox(height: 4),
                              Text(
                                'Access your AI trading terminal.',
                                style: NovaText.display(size: 13, color: c.mutedFg),
                              ),
                              const SizedBox(height: 22),
                              _AuthField(
                                controller: _email,
                                hint: 'you@firm.com',
                                icon: Icons.mail_outline_rounded,
                                keyboardType: TextInputType.emailAddress,
                                autofill: const [AutofillHints.email],
                                validator: (v) => (v == null || !v.contains('@'))
                                    ? 'Enter your email address'
                                    : null,
                              ),
                              const SizedBox(height: 10),
                              _AuthField(
                                controller: _password,
                                hint: '••••••••',
                                icon: Icons.lock_outline_rounded,
                                obscure: _obscure,
                                autofill: const [AutofillHints.password],
                                onToggleObscure: () =>
                                    setState(() => _obscure = !_obscure),
                                validator: (v) => (v == null || v.length < 6)
                                    ? 'At least 6 characters'
                                    : null,
                                onSubmitted: (_) => _submit(),
                              ),
                              const SizedBox(height: 14),
                              SizedBox(
                                height: 46,
                                child: _GradientButton(
                                  busy: _busy,
                                  label: 'Sign in',
                                  onTap: _submit,
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                      const SizedBox(height: 22),
                      Text(
                        "By continuing you agree to NOVA's Terms & Privacy.",
                        textAlign: TextAlign.center,
                        style: NovaText.display(size: 11, color: c.mutedFg),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

class _AuthField extends StatelessWidget {
  final TextEditingController controller;
  final String hint;
  final IconData icon;
  final bool obscure;
  final TextInputType? keyboardType;
  final List<String>? autofill;
  final String? Function(String?)? validator;
  final VoidCallback? onToggleObscure;
  final ValueChanged<String>? onSubmitted;

  const _AuthField({
    required this.controller,
    required this.hint,
    required this.icon,
    this.obscure = false,
    this.keyboardType,
    this.autofill,
    this.validator,
    this.onToggleObscure,
    this.onSubmitted,
  });

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return TextFormField(
      controller: controller,
      obscureText: obscure,
      keyboardType: keyboardType,
      autofillHints: autofill,
      validator: validator,
      onFieldSubmitted: onSubmitted,
      style: NovaText.display(size: 14, color: c.foreground),
      decoration: InputDecoration(
        hintText: hint,
        hintStyle: NovaText.display(size: 14, color: c.mutedFg),
        filled: true,
        fillColor: c.surface1,
        prefixIcon: Icon(icon, size: 17, color: c.mutedFg),
        prefixIconConstraints: const BoxConstraints(minWidth: 40),
        suffixIcon: onToggleObscure == null
            ? null
            : IconButton(
                onPressed: onToggleObscure,
                icon: Icon(
                  obscure ? Icons.visibility_outlined : Icons.visibility_off_outlined,
                  size: 17,
                  color: c.mutedFg,
                ),
              ),
        contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
        border: OutlineInputBorder(
          borderRadius: BorderRadius.circular(R.sm),
          borderSide: BorderSide(color: c.line),
        ),
        enabledBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(R.sm),
          borderSide: BorderSide(color: c.line),
        ),
        focusedBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(R.sm),
          borderSide: BorderSide(color: c.primary.withValues(alpha: 0.6), width: 1.8),
        ),
        errorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(R.sm),
          borderSide: BorderSide(color: c.bear),
        ),
        focusedErrorBorder: OutlineInputBorder(
          borderRadius: BorderRadius.circular(R.sm),
          borderSide: BorderSide(color: c.bear, width: 1.8),
        ),
        errorStyle: NovaText.display(size: 11, color: c.bear),
      ),
    );
  }
}

class _GradientButton extends StatelessWidget {
  final bool busy;
  final String label;
  final VoidCallback onTap;
  const _GradientButton({required this.busy, required this.label, required this.onTap});

  @override
  Widget build(BuildContext context) {
    final c = context.nova;
    return Opacity(
      opacity: busy ? 0.6 : 1,
      child: Material(
        borderRadius: BorderRadius.circular(R.sm),
        clipBehavior: Clip.antiAlias,
        color: Colors.transparent,
        child: Ink(
          decoration: BoxDecoration(
            gradient: c.gradientPrimary,
            borderRadius: BorderRadius.circular(R.sm),
            boxShadow: c.glow(c.primary),
          ),
          child: InkWell(
            onTap: busy ? null : onTap,
            child: Center(
              child: busy
                  ? SizedBox(
                      width: 18,
                      height: 18,
                      child: CircularProgressIndicator(
                        strokeWidth: 2,
                        color: c.background,
                      ),
                    )
                  : Row(
                      mainAxisAlignment: MainAxisAlignment.center,
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        Text(
                          label,
                          style: NovaText.display(
                            size: 14,
                            weight: FontWeight.w600,
                            color: c.background,
                          ),
                        ),
                        const SizedBox(width: 7),
                        Icon(Icons.arrow_forward_rounded, size: 17, color: c.background),
                      ],
                    ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Bloom extends StatelessWidget {
  final Color color;
  final double size;
  const _Bloom({required this.color, required this.size});

  @override
  Widget build(BuildContext context) => IgnorePointer(
        child: Container(
          width: size,
          height: size,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            gradient: RadialGradient(
              colors: [color, color.withValues(alpha: 0)],
              stops: const [0, 0.72],
            ),
          ),
        ),
      );
}
